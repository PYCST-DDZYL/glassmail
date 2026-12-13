// Screen states and their toolbar actions. Pure functions so they can be tested
// without the glasses runtime.
//   idle -> recording -> working -> draft -> countdown (5 s, cancel) -> sending -> sent
//                                       \-> (cancel) idle          any -> error
//   idle -> people (QR code + live contact list)    voice "添加联系人…" -> contact -> done
export const PHASES = ['idle', 'recording', 'working', 'pick', 'draft', 'editing', 'revising', 'contactEdit', 'contactWorking', 'countdown', 'sending', 'sent', 'error', 'people', 'contact', 'done'];
export const COUNTDOWN_SECONDS = 5;

const ACTIONS = {
  idle: [{ id: 'talk', label: '说话' }, { id: 'people', label: '联系人' }],
  recording: [{ id: 'stop', label: '结束' }, { id: 'abort', label: '取消' }],
  draft: [{ id: 'send', label: '发送' }, { id: 'edit', label: '修改' }, { id: 'change', label: '换人' }, { id: 'cancel', label: '取消' }],
  editing: [{ id: 'stop', label: '结束' }, { id: 'abort', label: '取消' }],
  countdown: [{ id: 'hold', label: '取消发送' }],
  sent: [{ id: 'new', label: '再写' }],
  people: [{ id: 'new', label: '返回' }],
  contact: [{ id: 'save', label: '保存' }, { id: 'edit', label: '修改' }, { id: 'new', label: '取消' }],
  contactEdit: [{ id: 'stop', label: '结束' }, { id: 'abort', label: '取消' }],
  done: [{ id: 'new', label: '好的' }],
  error: [{ id: 'redo', label: '重说' }, { id: 'new', label: '返回' }],
};

export function actionsFor(phase) {
  return (ACTIONS[phase] || []).map((a) => ({ ...a }));
}

export function statusFor(phase) {
  return { idle: '就绪', recording: '正在听', working: '正在起草', pick: '发给谁？', draft: '确认后发送',
    editing: '说出修改', revising: '正在修改', countdown: '即将发送', sending: '正在发送', sent: '已发送', error: '出错了', people: '联系人',
    contact: '确认联系人', contactEdit: '说出修改', contactWorking: '正在整理', done: '完成' }[phase] || '';
}

// Recording may (re)start only when nothing is in flight.
export function canRecord(phase) {
  return phase === 'idle' || phase === 'pick' || phase === 'draft' || phase === 'sent' || phase === 'error'
    || phase === 'contact' || phase === 'done';
}

// Recipient picker: one button per contact, then 重说 / 取消. Contacts are names or
// {name, email}; the mail domain is shown so two similar names can be told apart, and
// the suggested person (the AI's guess) comes first.
export function pickActions(contacts, suggest = '') {
  const list = contacts.map((c) => (typeof c === 'string' ? { name: c, email: '' } : c));
  const i = list.findIndex((c) => c.name === suggest);
  if (i > 0) list.unshift(list.splice(i, 1)[0]);
  return list.map((c) => {
    const at = String(c.email || '').lastIndexOf('@');
    return { id: 'pick:' + c.name, label: at >= 0 ? c.name + ' · ' + c.email.slice(at + 1) : c.name };
  }).concat([{ id: 'redo', label: '重说' }, { id: 'cancel', label: '取消' }]);
}

export function moveFocus(focus, count, step) {
  if (count < 1) return 0;
  return (focus + step + count) % count;
}

export function sentMessage(result, draft) {
  return result.dry_run
    ? '演示邮件已保存'
    : `已发给 ${draft.contact}`;
}
