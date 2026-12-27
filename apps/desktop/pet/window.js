const character = document.querySelector('.character');
let sprite = document.querySelector('.pet-sprite');
let shown;
let working = false;
let typingTimer;
let typing;
let oneShot;
let asleep = false;
let gaze = 'center';
let lastAttention = Date.now();
const between = (min, max) => min + Math.random() * (max - min);
let nextBlink = lastAttention + between(4000, 8000);
let nextStretch = lastAttention + between(35000, 56000);
const queue = [];
const reactions = new Set(['send', 'complete', 'confirm', 'file', 'land']);
const stillAndIdle = new Set(['blink', 'stretch', 'wave', 'doze', 'wake']);
const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');

function show(name, { action = true, once = false, direction } = {}) {
  const tag = `${name}:${once}:${direction ?? ''}`;
  if (shown === tag) return sprite;
  shown = tag;
  const next = document.createElement('span');
  next.className = 'pet-sprite';
  if (action) {
    next.dataset.action = name;
    if (direction) next.dataset.gaze = direction;
    if (once) next.dataset.actionOnce = '';
  } else {
    next.dataset.motion = name;
    if (once) next.classList.add('pet-sprite-once');
  }
  sprite.replaceWith(next);
  sprite = next;
  return next;
}

function render() {
  if (oneShot) return;
  const reaction = queue.shift();
  if (reaction && !reducedMotion.matches) {
    oneShot = reaction;
    const frame = show(reaction, {
      action: reactions.has(reaction) || stillAndIdle.has(reaction),
      once: true,
    });
    frame.addEventListener(
      'animationend',
      () => {
        if (sprite !== frame) return;
        oneShot = undefined;
        if (reaction === 'complete') queue.unshift('heart');
        render();
      },
      { once: true },
    );
    return;
  }
  if (!reducedMotion.matches && typing) {
    const frame = show('typing');
    frame.style.setProperty('--pet-typing-duration', typing === 'typing-fast' ? '480ms' : '740ms');
  } else if (!reducedMotion.matches && working) show('working');
  else if (!reducedMotion.matches && asleep) show('sleep');
  else if (!reducedMotion.matches && gaze !== 'center') show('gaze', { direction: gaze });
  else show('breathe');
}

function stopTyping() {
  clearTimeout(typingTimer);
  typing = undefined;
}

function enqueue(action) {
  if (reducedMotion.matches || oneShot === action || queue.includes(action)) return;
  if (queue.length < 5) queue.push(action);
  render();
}

function notice(wake = true) {
  lastAttention = Date.now();
  if (asleep && wake) {
    asleep = false;
    enqueue('wake');
  }
}

window.lightmaoPet.onMotion((motion) => enqueue(motion));

window.lightmaoPet.onLook((direction) => {
  gaze = direction;
  if (direction !== 'center') notice(false);
  render();
});

window.lightmaoPet.onSkin((skin) => {
  document.documentElement.dataset.lightmaoSkin = skin;
});

window.lightmaoPet.onActivity((activity) => {
  if (activity === 'reset') {
    stopTyping();
    working = false;
    gaze = 'center';
    oneShot = undefined;
    queue.length = 0;
  } else if (activity === 'working' || activity === 'idle') {
    working = activity === 'working';
    if (working) notice();
    else lastAttention = Date.now();
  } else if (activity === 'typing' || activity === 'typing-fast') {
    notice();
    clearTimeout(typingTimer);
    typing = activity;
    typingTimer = setTimeout(() => {
      stopTyping();
      render();
    }, 1400);
  } else if (activity === 'typing-stop') {
    stopTyping();
  } else if (reactions.has(activity)) {
    notice();
    if (activity === 'send') stopTyping();
    enqueue(activity);
    return;
  }
  render();
});

reducedMotion.addEventListener('change', () => {
  queue.length = 0;
  oneShot = undefined;
  render();
});

character.addEventListener('click', () => {
  const wasAsleep = asleep;
  notice();
  if (!wasAsleep) enqueue('petting');
});

setInterval(() => {
  if (oneShot || working || typing || asleep || reducedMotion.matches) return;
  const now = Date.now();
  if (now - lastAttention >= 90000) {
    asleep = true;
    enqueue('doze');
  } else if (gaze === 'center' && now >= nextStretch && now - lastAttention > 12000) {
    nextStretch = now + between(35000, 56000);
    enqueue('stretch');
  } else if (gaze === 'center' && now >= nextBlink) {
    nextBlink = now + between(4000, 8000);
    enqueue('blink');
  }
}, 230);

enqueue('wave');

document.querySelector('#open').addEventListener('click', () => window.lightmaoPet.openWorkbench());
document.querySelector('#voice').addEventListener('click', () => window.lightmaoPet.openVoice());
window.lightmaoPet.onVoice((visible) => {
  const button = document.querySelector('#voice');
  button.setAttribute('aria-expanded', String(visible));
  button.dataset.tooltip = visible ? '关闭语音' : '语音聊天';
  button.setAttribute('aria-label', button.dataset.tooltip);
  if (visible) notice();
});
document.querySelector('#hide').addEventListener('click', () => window.lightmaoPet.hide());
