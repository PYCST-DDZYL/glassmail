// Voice commands for the address book, parsed on the glasses (no AI involved):
//   添加联系人，张三，QQ 号 12345678      -> {action: 'add', name: '张三', email: '12345678@qq.com'}
//   添加联系人李四，邮箱 lisi@163.com      -> {action: 'add', name: '李四', email: 'lisi@163.com'}
//   删除联系人张三                          -> {action: 'remove', name: '张三'}
// Anything else returns null and goes to email drafting. A command missing a part
// returns {action, problem} so the screen can say what is missing.

const DIGITS = {'零': '0', '〇': '0', '一': '1', '幺': '1', '二': '2', '两': '2', '三': '3', '四': '4', '五': '5', '六': '6', '七': '7', '八': '8', '九': '9'};
const ADD = /(添加|新增|新建|加一?个?|存一?个?|保存)(一下)?(新的)?联系人|加到(通讯录|联系人)/;
const REMOVE = /(删除|删掉|删|移除)(一下)?(这个)?联系人/;
const REMOVE_FROM = /把(.{1,20}?)从(通讯录|联系人)(里|中)?(删除|删掉|移除)/;
const QQ = /(qq|扣扣|QQ|Qq)\s*(号码|号)?\s*(是|为|:|：)?\s*([0-9零〇一幺二两三四五六七八九\s]{5,20})/;
const EMAIL_WORD = /(邮箱|邮件地址|电子邮件|email|e-mail|Email)(地址)?\s*(是|为|:|：)?/i;

export function toDigits(s) {
  return String(s).replace(/[零〇一幺二两三四五六七八九]/g, (c) => DIGITS[c]).replace(/\s+/g, '');
}

// Spoken email -> address: "lisi 艾特 163 点 com" -> "lisi@163.com".
export function spokenEmail(s) {
  let t = String(s).replace(/(艾特|圈a|at\b|ＡＴ|＠)/gi, '@').replace(/(点|dot\b|。|．)/gi, '.');
  t = toDigits(t).replace(/[\s，,、]+/g, '').toLowerCase();
  const m = t.match(/[a-z0-9._%+-]+@[a-z0-9-]+(\.[a-z0-9-]+)+/);
  return m ? m[0].replace(/\.+$/, '') : '';
}

function cleanName(s) {
  return String(s).replace(/^[\s，,。.、：:]*(叫做?|名字(是|叫)|是)?/, '')
    .replace(/(他|她)?(的)?[\s，,。.、：:！!？?]*$/, '').replace(/[\s，,。.、：:]/g, '').slice(0, 20);
}

export function parseContactCommand(text) {
  const t = String(text || '').trim();
  if (!t) return null;
  // Only a sentence that starts with the command ("请/帮我" allowed); "说把李四加到联系人" inside a mail is not one.
  const early = (m) => m && m.index <= 4;
  const from = t.match(REMOVE_FROM);
  if (early(from)) {
    const name = cleanName(from[1]);
    return name ? {action: 'remove', name} : {action: 'remove', problem: '没听清要删除谁'};
  }
  const rm = t.match(REMOVE);
  if (early(rm)) {
    const name = cleanName(t.slice(rm.index + rm[0].length));
    return name ? {action: 'remove', name} : {action: 'remove', problem: '没听清要删除谁'};
  }
  const add = t.match(ADD);
  if (!early(add)) return null;
  let rest = t.slice(add.index + add[0].length);
  let email = '';
  const qq = rest.match(QQ);
  const ew = rest.match(EMAIL_WORD);
  let cut = rest.length;
  if (qq) {
    const num = toDigits(qq[4]);
    if (/^[1-9][0-9]{4,11}$/.test(num)) email = num + '@qq.com';
    cut = Math.min(cut, qq.index);
  }
  if (!email && ew) email = spokenEmail(rest.slice(ew.index + ew[0].length));
  if (ew) cut = Math.min(cut, ew.index);
  if (!email && !qq && !ew) {
    const anywhere = spokenEmail(rest);
    if (anywhere) { email = anywhere; const at = rest.search(/[a-zA-Z0-9]/); if (at >= 0) cut = Math.min(cut, at); }
  }
  const name = cleanName(rest.slice(0, cut));
  if (!name) return {action: 'add', problem: '没听清联系人的名字，请这样说：添加联系人，张三，QQ 号 12345678'};
  if (!email) return {action: 'add', name, problem: '没听清邮箱。QQ 邮箱可以直接说 QQ 号；其他邮箱请一个字母一个字母地念'};
  return {action: 'add', name, email};
}

// "zhangsan@qq.com" -> "qq.com" (to tell two people with similar names apart).
export function domainOf(email) {
  const i = String(email || '').lastIndexOf('@');
  return i >= 0 ? String(email).slice(i + 1) : '';
}
