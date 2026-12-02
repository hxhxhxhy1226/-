// dialogs.js: modal dialogs via <dialog>.showModal(). Esc closes them through the
// native cancel event and focus returns to the control that opened the dialog.
import { $, el } from './util.js';

const openers = new WeakMap();
let confirmResolve = null;

export function openDialog(dlg, opener = document.activeElement) {
  openers.set(dlg, opener);
  if (!dlg.open) dlg.showModal();
}

export function closeDialog(dlg) {
  if (dlg.open) dlg.close();
}

export function initDialogs() {
  for (const dlg of document.querySelectorAll('dialog')) {
    dlg.addEventListener('close', () => {
      const back = openers.get(dlg);
      openers.delete(dlg);
      if (back && back.isConnected && typeof back.focus === 'function') back.focus();
    });
  }
  const dlg = $('dlg-confirm');
  $('confirm-ok').addEventListener('click', () => { dlg.returnValue = 'ok'; dlg.close(); });
  $('confirm-cancel').addEventListener('click', () => { dlg.returnValue = 'cancel'; dlg.close(); });
  dlg.addEventListener('close', () => {
    const resolve = confirmResolve;
    confirmResolve = null;
    if (resolve) resolve(dlg.returnValue === 'ok');
  });
}

// Ask before hard-to-reverse actions. rows: [[label, value], ...] shown as text.
// Resolves true only for the confirm button; Esc and 取消 resolve false.
export function confirmDialog({ title, message = '', rows = [], confirmText = '确认' }) {
  const dlg = $('dlg-confirm');
  if (confirmResolve) { confirmResolve(false); confirmResolve = null; }
  $('confirm-title').textContent = title;
  $('confirm-message').textContent = message;
  $('confirm-message').hidden = !message;
  $('confirm-rows').replaceChildren(...rows.map(([k, v]) => el('div', { class: 'kv' },
    el('dt', { text: k }), el('dd', { text: v }))));
  $('confirm-ok').textContent = confirmText;
  return new Promise((resolve) => {
    confirmResolve = resolve;
    dlg.returnValue = '';
    openDialog(dlg);
    $('confirm-cancel').focus();
  });
}
