/*
 * «Чатик P2P» — the friends chat without a server.
 * Phones find each other through public Nostr relays (Trystero) and then talk directly over WebRTC.
 * Every phone keeps its own full copy of the chat in IndexedDB; when two phones meet online they
 * send each other whatever the other one is missing.
 */

import { joinRoom } from './trystero.js';

const APP_ID = 'chatik-p2p/v1';
const MAX_PHOTO_SIDE = 1600;
const MAX_VOICE_MS = 5 * 60 * 1000;
const MAX_RECEIVE_BYTES = 25 * 1024 * 1024;
const CODE_ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789';

const $ = (selector) => document.querySelector(selector);
const ui = {
  setup: $('#setup'),
  setupForm: $('#setup-form'),
  nameInput: $('#name-input'),
  codeInput: $('#code-input'),
  newCodeButton: $('#new-code-button'),
  setupError: $('#setup-error'),
  chat: $('#chat'),
  status: $('#status'),
  hint: $('#hint'),
  notifyButton: $('#notify-button'),
  menuButton: $('#menu-button'),
  menu: $('#menu'),
  inviteButton: $('#invite-button'),
  leaveButton: $('#leave-button'),
  messages: $('#messages'),
  composeRow: $('#compose-row'),
  photoButton: $('#photo-button'),
  photoInput: $('#photo-input'),
  textInput: $('#text-input'),
  sendButton: $('#send-button'),
  micButton: $('#mic-button'),
  recordRow: $('#record-row'),
  recordCancel: $('#record-cancel'),
  recordSend: $('#record-send'),
  recordTime: $('#record-time'),
  viewer: $('#viewer'),
  toast: $('#toast'),
};

const state = {
  name: localStorage.getItem('chatik.name') || '',
  code: localStorage.getItem('chatik.code') || '',
  deviceId: localStorage.getItem('chatik.device') || '',
  roomKey: '',
  room: null,
  actions: null,
  peers: new Map(), // peerId -> name
  messages: new Map(), // id -> message
  mediaUrls: new Map(), // id -> object URL
  elements: new Map(), // id -> bubble element
  hintTimer: 0,
};

if (!state.deviceId) {
  state.deviceId = crypto.randomUUID();
  localStorage.setItem('chatik.device', state.deviceId);
}

// ---------------------------------------------------------------------------
// Storage: one IndexedDB store with the messages of every chat this phone has joined
// ---------------------------------------------------------------------------

const dbReady = new Promise((resolve, reject) => {
  const request = indexedDB.open('chatik-p2p', 1);
  request.onupgradeneeded = () => {
    const store = request.result.createObjectStore('messages', { keyPath: 'id' });
    store.createIndex('room', 'room');
  };
  request.onsuccess = () => resolve(request.result);
  request.onerror = () => reject(request.error);
});

async function dbRequest(mode, makeRequest) {
  const db = await dbReady;
  return new Promise((resolve, reject) => {
    const transaction = db.transaction('messages', mode);
    const request = makeRequest(transaction.objectStore('messages'));
    transaction.oncomplete = () => resolve(request.result);
    transaction.onerror = () => reject(transaction.error);
  });
}

const saveMessage = (message) => dbRequest('readwrite', (store) => store.put(message));
const loadMessages = (roomKey) => dbRequest('readonly', (store) => store.index('room').getAll(roomKey));

async function sha256Hex(textValue) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(textValue));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

// ---------------------------------------------------------------------------
// Setup screen
// ---------------------------------------------------------------------------

function newCode() {
  const random = crypto.getRandomValues(new Uint8Array(12));
  const letters = Array.from(random, (value) => CODE_ALPHABET[value % CODE_ALPHABET.length]).join('');
  return letters.match(/.{4}/g).join('-');
}

function cleanCode(value) {
  return String(value || '').trim().toLowerCase();
}

function showSetup(message = '') {
  ui.chat.hidden = true;
  ui.setup.hidden = false;
  ui.nameInput.value = state.name;
  ui.codeInput.value = state.code || ui.codeInput.value;
  ui.setupError.textContent = message;
  ui.setupError.hidden = !message;
}

ui.newCodeButton.addEventListener('click', () => {
  ui.codeInput.value = newCode();
});

ui.setupForm.addEventListener('submit', (event) => {
  event.preventDefault();
  const name = ui.nameInput.value.replace(/\s+/g, ' ').trim().slice(0, 32);
  const code = cleanCode(ui.codeInput.value);
  if (!name) {
    showSetup('Введите имя');
    return;
  }
  if (code.length < 6) {
    showSetup('Код чата — минимум 6 символов. Нажмите «Новый», чтобы получить надёжный код.');
    return;
  }
  state.name = name;
  state.code = code;
  localStorage.setItem('chatik.name', name);
  localStorage.setItem('chatik.code', code);
  openChat();
});

// ---------------------------------------------------------------------------
// Chat screen
// ---------------------------------------------------------------------------

async function openChat() {
  ui.setup.hidden = true;
  ui.chat.hidden = false;
  state.roomKey = (await sha256Hex(`chatik-room:${state.code}`)).slice(0, 32);
  state.messages.clear();
  state.elements.clear();
  for (const url of state.mediaUrls.values()) {
    URL.revokeObjectURL(url);
  }
  state.mediaUrls.clear();
  ui.messages.replaceChildren();

  const stored = await loadMessages(state.roomKey);
  stored.sort((a, b) => a.ts - b.ts);
  for (const message of stored) {
    state.messages.set(message.id, message);
    insertBubble(message);
  }
  showEmptyState();
  scrollToEnd();
  refreshNotifyButton();
  connect();
}

function connect() {
  state.peers.clear();
  state.room = joinRoom({ appId: APP_ID, password: state.code, maxReceiveBytes: MAX_RECEIVE_BYTES }, state.code);
  const room = state.room;
  const actions = {
    hello: room.makeAction('hello'),
    msg: room.makeAction('msg'),
    media: room.makeAction('media'),
    ack: room.makeAction('ack'),
  };
  state.actions = actions;

  room.onPeerJoin(({ peerId }) => {
    actions.hello.send({ name: state.name, ids: [...state.messages.keys()] }, { target: peerId }).catch(warn);
  });
  room.onPeerLeave(({ peerId }) => {
    state.peers.delete(peerId);
    updateStatus();
  });
  room.onError((error) => {
    console.warn('[p2p]', error.code, error.message);
    if (error.code === 'relay-failed') {
      updateStatus('нет связи с сетью поиска — проверьте интернет');
    }
  });

  actions.hello.onMessage(async (data, { peerId }) => {
    state.peers.set(peerId, String(data?.name || 'Друг').slice(0, 32));
    updateStatus();
    const theirIds = new Set(Array.isArray(data?.ids) ? data.ids : []);
    markDelivered([...theirIds]);
    const missing = [...state.messages.values()].filter((message) => !theirIds.has(message.id));
    missing.sort((a, b) => a.ts - b.ts);
    for (const message of missing) {
      await sendTo(message, peerId).catch(warn);
    }
  });

  actions.msg.onMessage((data, { peerId }) => receive(data, null, peerId));
  actions.media.onMessage((bytes, { peerId, metadata }) => {
    const type = typeof metadata?.mime === 'string' ? metadata.mime : 'application/octet-stream';
    receive(metadata, new Blob([bytes], { type }), peerId);
  });
  actions.ack.onMessage((data) => markDelivered(Array.isArray(data?.ids) ? data.ids : []));

  updateStatus();
}

async function reconnect() {
  const old = state.room;
  state.room = null;
  if (old) {
    await old.leave().catch(() => {});
  }
  if (!ui.chat.hidden && state.code) {
    connect();
  }
}

/** Sends one stored message to one peer (or to everybody when peerId is null). */
function sendTo(message, peerId) {
  const target = peerId ? { target: peerId } : {};
  const { blob, delivered, room, ...wire } = message;
  if (blob) {
    return state.actions.media.send(blob, { ...target, metadata: wire });
  }
  return state.actions.msg.send(wire, target);
}

async function receive(data, blob, peerId) {
  const message = cleanIncoming(data, blob);
  if (!message) {
    return;
  }
  state.actions?.ack.send({ ids: [message.id] }, { target: peerId }).catch(warn);
  if (state.messages.has(message.id)) {
    return;
  }
  state.messages.set(message.id, message);
  await saveMessage(message);
  const nearEnd = isNearEnd();
  insertBubble(message);
  showEmptyState();
  if (nearEnd) {
    scrollToEnd();
  }
  notify(message);
}

function cleanIncoming(data, blob) {
  if (!data || typeof data.id !== 'string' || data.id.length > 64 || typeof data.ts !== 'number') {
    return null;
  }
  const kind = ['text', 'photo', 'voice'].includes(data.kind) ? data.kind : null;
  if (!kind || (kind !== 'text' && !blob)) {
    return null;
  }
  return {
    id: data.id,
    room: state.roomKey,
    ts: Math.min(data.ts, Date.now() + 60 * 1000),
    kind,
    author: String(data.author || 'Друг').slice(0, 32),
    authorId: String(data.authorId || '').slice(0, 64),
    text: kind === 'text' ? String(data.text || '').slice(0, 4000) : '',
    duration: Number(data.duration) || 0,
    mime: blob ? blob.type : '',
    blob: blob || null,
    delivered: true,
  };
}

async function postMessage(kind, fields) {
  const message = {
    id: crypto.randomUUID(),
    room: state.roomKey,
    ts: Date.now(),
    kind,
    author: state.name,
    authorId: state.deviceId,
    text: '',
    duration: 0,
    mime: '',
    blob: null,
    delivered: false,
    ...fields,
  };
  state.messages.set(message.id, message);
  await saveMessage(message);
  insertBubble(message);
  showEmptyState();
  scrollToEnd();
  if (state.peers.size && state.actions) {
    sendTo(message, null).catch(warn);
  }
}

async function markDelivered(ids) {
  for (const id of ids) {
    const message = state.messages.get(id);
    if (message && !message.delivered && message.authorId === state.deviceId) {
      message.delivered = true;
      await saveMessage(message);
      updateMeta(message);
    }
  }
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

function insertBubble(message) {
  const bubble = document.createElement('div');
  bubble.className = 'bubble';
  bubble.dataset.ts = String(message.ts);
  const own = message.authorId === state.deviceId;
  if (own) {
    bubble.classList.add('own');
  } else {
    const author = document.createElement('div');
    author.className = 'author';
    author.textContent = message.author;
    bubble.append(author);
  }

  if (message.kind === 'text') {
    const body = document.createElement('div');
    body.className = 'text';
    appendLinkified(body, message.text);
    bubble.append(body);
  } else if (message.kind === 'photo') {
    const image = document.createElement('img');
    image.className = 'photo';
    image.alt = 'Фото';
    image.src = mediaUrl(message);
    image.addEventListener('click', () => openViewer(image.src));
    image.addEventListener('load', () => {
      if (isNearEnd(400)) {
        scrollToEnd();
      }
    });
    bubble.append(image);
  } else {
    const audio = document.createElement('audio');
    audio.controls = true;
    audio.preload = 'metadata';
    audio.src = mediaUrl(message);
    bubble.append(audio);
  }

  const meta = document.createElement('div');
  meta.className = 'meta';
  bubble.append(meta);
  state.elements.set(message.id, bubble);
  updateMeta(message);

  // Keep the list in time order: messages from a sync can be older than the ones on screen.
  const after = [...ui.messages.querySelectorAll('.bubble')].find((item) => Number(item.dataset.ts) > message.ts);
  ui.messages.insertBefore(bubble, after || null);
}

function updateMeta(message) {
  const bubble = state.elements.get(message.id);
  if (!bubble) {
    return;
  }
  const own = message.authorId === state.deviceId;
  const parts = [formatTime(message.ts)];
  if (message.kind === 'voice' && message.duration) {
    parts.unshift(formatDuration(message.duration));
  }
  if (own) {
    parts.push(message.delivered ? '✓✓' : '✓');
  }
  const meta = bubble.querySelector('.meta');
  meta.textContent = parts.join(' · ');
  meta.title = own ? (message.delivered ? 'Доставлено' : 'Сохранено у вас, ждёт собеседника') : '';
}

function mediaUrl(message) {
  if (!state.mediaUrls.has(message.id)) {
    state.mediaUrls.set(message.id, URL.createObjectURL(message.blob));
  }
  return state.mediaUrls.get(message.id);
}

function appendLinkified(element, textValue) {
  const pattern = /https?:\/\/[^\s<>"']+/g;
  let last = 0;
  for (const match of textValue.matchAll(pattern)) {
    element.append(textValue.slice(last, match.index));
    const link = document.createElement('a');
    link.href = match[0];
    link.textContent = match[0];
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    element.append(link);
    last = match.index + match[0].length;
  }
  element.append(textValue.slice(last));
}

function showEmptyState() {
  const empty = ui.messages.querySelector('.empty');
  if (state.messages.size && empty) {
    empty.remove();
  } else if (!state.messages.size && !empty) {
    const placeholder = document.createElement('p');
    placeholder.className = 'empty';
    placeholder.textContent = 'Сообщений пока нет. Пригласите друга через меню ⋮ и напишите первым.';
    ui.messages.append(placeholder);
  }
}

function updateStatus(problem = '') {
  const names = [...new Set(state.peers.values())];
  ui.status.classList.toggle('online', names.length > 0);
  if (names.length) {
    ui.status.textContent = `в сети: ${names.join(', ')}`;
  } else {
    ui.status.textContent = problem || 'ищем собеседника…';
  }
  clearTimeout(state.hintTimer);
  if (names.length) {
    ui.hint.hidden = true;
  } else {
    state.hintTimer = setTimeout(() => {
      ui.hint.textContent =
        'Собеседника сейчас нет в сети. Сообщения сохранятся на вашем телефоне и дойдут, когда вы оба откроете чат.';
      ui.hint.hidden = state.peers.size > 0;
    }, 8000);
  }
}

function formatTime(ts) {
  const date = new Date(ts);
  const time = date.toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });
  if (date.toDateString() === new Date().toDateString()) {
    return time;
  }
  return `${date.toLocaleDateString('ru-RU', { day: '2-digit', month: '2-digit' })} ${time}`;
}

function formatDuration(seconds) {
  const total = Math.round(seconds);
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`;
}

function isNearEnd(margin = 120) {
  const list = ui.messages;
  return list.scrollHeight - list.scrollTop - list.clientHeight < margin;
}

function scrollToEnd() {
  ui.messages.scrollTop = ui.messages.scrollHeight;
}

function openViewer(src) {
  ui.viewer.querySelector('img').src = src;
  ui.viewer.hidden = false;
}

ui.viewer.addEventListener('click', () => {
  ui.viewer.hidden = true;
});

let toastTimer = 0;
function toast(message) {
  ui.toast.textContent = message;
  ui.toast.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    ui.toast.hidden = true;
  }, 3500);
}

function warn(error) {
  console.warn('[p2p]', error);
}

// ---------------------------------------------------------------------------
// Writing: text, photos, voice
// ---------------------------------------------------------------------------

function refreshComposer() {
  const hasText = ui.textInput.value.trim().length > 0;
  ui.sendButton.hidden = !hasText;
  ui.micButton.hidden = hasText;
  ui.textInput.style.height = 'auto';
  ui.textInput.style.height = `${Math.min(ui.textInput.scrollHeight + 2, 140)}px`;
}

function sendText() {
  const textValue = ui.textInput.value.trim();
  if (!textValue) {
    return;
  }
  ui.textInput.value = '';
  refreshComposer();
  postMessage('text', { text: textValue.slice(0, 4000) });
}

ui.textInput.addEventListener('input', refreshComposer);
ui.textInput.addEventListener('keydown', (event) => {
  if (event.key === 'Enter' && !event.shiftKey && !event.isComposing && matchMedia('(pointer: fine)').matches) {
    event.preventDefault();
    sendText();
  }
});
ui.sendButton.addEventListener('click', sendText);

ui.photoButton.addEventListener('click', () => ui.photoInput.click());
ui.photoInput.addEventListener('change', async () => {
  const file = ui.photoInput.files?.[0];
  ui.photoInput.value = '';
  if (!file) {
    return;
  }
  const photo = await shrinkPhoto(file);
  if (!photo) {
    toast('Не получилось открыть это фото');
    return;
  }
  postMessage('photo', { blob: photo, mime: photo.type });
});

/** Re-encodes the photo: at most 1600 px and without metadata such as the location. */
async function shrinkPhoto(file) {
  try {
    const bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' });
    const scale = Math.min(1, MAX_PHOTO_SIDE / Math.max(bitmap.width, bitmap.height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(bitmap.width * scale));
    canvas.height = Math.max(1, Math.round(bitmap.height * scale));
    canvas.getContext('2d').drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    bitmap.close();
    return await new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.82));
  } catch (error) {
    warn(error);
    return null;
  }
}

const recording = { recorder: null, stream: null, chunks: [], startedAt: 0, timer: 0 };

ui.micButton.addEventListener('click', startRecording);
ui.recordCancel.addEventListener('click', () => stopRecording(false));
ui.recordSend.addEventListener('click', () => stopRecording(true));

async function startRecording() {
  if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined') {
    toast('Этот браузер не умеет записывать голос');
    return;
  }
  try {
    recording.stream = await navigator.mediaDevices.getUserMedia({ audio: true });
  } catch (error) {
    warn(error);
    toast('Нет доступа к микрофону. Разрешите его в настройках браузера.');
    return;
  }
  const mimeType = ['audio/webm;codecs=opus', 'audio/mp4', 'audio/webm', 'audio/ogg;codecs=opus'].find(
    (type) => MediaRecorder.isTypeSupported?.(type),
  );
  recording.recorder = new MediaRecorder(recording.stream, mimeType ? { mimeType } : undefined);
  recording.chunks = [];
  recording.recorder.addEventListener('dataavailable', (event) => {
    if (event.data.size) {
      recording.chunks.push(event.data);
    }
  });
  recording.recorder.start(500);
  recording.startedAt = Date.now();
  ui.composeRow.hidden = true;
  ui.recordRow.hidden = false;
  ui.recordTime.textContent = '0:00';
  recording.timer = setInterval(() => {
    const elapsed = Date.now() - recording.startedAt;
    ui.recordTime.textContent = formatDuration(elapsed / 1000);
    if (elapsed >= MAX_VOICE_MS) {
      stopRecording(true);
    }
  }, 250);
}

async function stopRecording(send) {
  const { recorder, stream } = recording;
  if (!recorder) {
    return;
  }
  recording.recorder = null;
  clearInterval(recording.timer);
  const duration = (Date.now() - recording.startedAt) / 1000;
  await new Promise((resolve) => {
    recorder.addEventListener('stop', resolve, { once: true });
    recorder.stop();
  });
  stream.getTracks().forEach((track) => track.stop());
  ui.recordRow.hidden = true;
  ui.composeRow.hidden = false;
  const blob = new Blob(recording.chunks, { type: (recorder.mimeType || 'audio/webm').split(';')[0] });
  recording.chunks = [];
  if (send && blob.size && duration >= 0.5) {
    postMessage('voice', { blob, mime: blob.type, duration });
  }
}

// ---------------------------------------------------------------------------
// Menu, invitations, notifications
// ---------------------------------------------------------------------------

ui.menuButton.addEventListener('click', (event) => {
  event.stopPropagation();
  ui.menu.hidden = !ui.menu.hidden;
});
document.addEventListener('click', () => {
  ui.menu.hidden = true;
});

ui.inviteButton.addEventListener('click', async () => {
  const link = `${location.origin}${location.pathname}#room=${encodeURIComponent(state.code)}`;
  const shareData = { title: 'Чатик P2P', text: 'Заходи в наш чат:', url: link };
  if (navigator.share) {
    try {
      await navigator.share(shareData);
      return;
    } catch (error) {
      if (error.name === 'AbortError') {
        return;
      }
    }
  }
  try {
    await navigator.clipboard.writeText(link);
    toast('Ссылка-приглашение скопирована. Отправьте её другу.');
  } catch {
    prompt('Скопируйте ссылку-приглашение:', link);
  }
});

ui.leaveButton.addEventListener('click', async () => {
  if (!confirm('Выйти из этого чата? Переписка останется на телефоне и вернётся, если войти с тем же кодом.')) {
    return;
  }
  const old = state.room;
  state.room = null;
  state.actions = null;
  await old?.leave().catch(() => {});
  state.code = '';
  localStorage.removeItem('chatik.code');
  showSetup();
});

function refreshNotifyButton() {
  ui.notifyButton.hidden = !('Notification' in window) || Notification.permission !== 'default';
}

ui.notifyButton.addEventListener('click', async () => {
  await Notification.requestPermission();
  refreshNotifyButton();
  if (Notification.permission === 'granted') {
    toast('Уведомления включены — пока чат открыт или свёрнут недавно.');
  }
});

async function notify(message) {
  if (!document.hidden || !('Notification' in window) || Notification.permission !== 'granted') {
    return;
  }
  const body = message.kind === 'text' ? message.text.slice(0, 180) : message.kind === 'photo' ? '📷 Фото' : '🎤 Голосовое сообщение';
  try {
    const registration = await navigator.serviceWorker?.ready;
    await registration.showNotification(message.author, {
      body,
      tag: 'chatik-p2p',
      renotify: true,
      icon: 'icons/icon-192.png',
      badge: 'icons/badge-96.png',
    });
  } catch (error) {
    warn(error);
  }
}

// After the phone wakes up or the network returns, look for the other phone again.
document.addEventListener('visibilitychange', () => {
  if (!document.hidden && state.room && state.peers.size === 0) {
    reconnect();
  }
});
window.addEventListener('online', () => {
  if (state.room && state.peers.size === 0) {
    reconnect();
  }
});

// ---------------------------------------------------------------------------
// Start
// ---------------------------------------------------------------------------

if ('serviceWorker' in navigator && window.isSecureContext) {
  navigator.serviceWorker.register('sw.js').catch(warn);
}

const invited = /[#&]room=([^&]+)/.exec(location.hash);
if (invited) {
  const code = cleanCode(decodeURIComponent(invited[1]));
  history.replaceState(null, '', location.pathname + location.search);
  if (code && code !== state.code) {
    state.code = '';
    ui.codeInput.value = code;
  }
}

if (state.name && state.code) {
  openChat();
} else {
  showSetup();
}
