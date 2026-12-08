/**
 * Zero-dependency semantic glossary for QQ built-in yellow-face emojis.
 *
 * QQ Bot protocol sends built-in faces as markup decoded into `【表情: <name>】`
 * plain text without image pixels. Without semantic hints, LLMs tend to interpret
 * names like `吃糖`, `呲牙`, `狗头`, or `微笑` literally. This module provides
 * on-demand emotional context ONLY when a face tag actually appears.
 */

export const QQ_FACE_GLOSSARY = Object.freeze({
  吃糖: '嘴里叼着糖果的小得意/惬意/可爱/撒娇语气（不是真的在吃糖）',
  呲牙: '咧嘴憨笑、逗你玩或开心调侃的语气（不是真的在呲牙）',
  狗头: '经典 doge 护体，表示开玩笑、调侃或轻微反讽（不是在聊小狗）',
  微笑: '经典 QQ 礼貌假笑，常带无语、敷衍、吐槽或轻微阴阳怪气（不是单纯开心笑）',
  吃瓜: '好奇围观、看热闹/听八卦的心态（不是真的在吃西瓜）',
  擦汗: '尴尬、捏把汗或庆幸的无奈语气（不是物理出汗）',
  流汗: '尴尬、无语或有点紧张（不是物理出汗）',
  摸鱼: '摆烂、偷懒放松、不想干活的状态（不是真的在摸鱼）',
  敲打: '俏皮地轻敲一下表示吐槽、催促或撒娇抗议（不是真的打人）',
  裂开: '心态崩了、无语、破防或震惊（搞笑夸张的崩溃感）',
  石化: '惊呆了、愣住、一时间不知道怎么接话',
  破防: '被戳中痛点或感动/好笑到绷不住',
  捂脸: '哭笑不得、无奈又好笑或有点不好意思',
  笑哭: '笑到流泪、觉得太好笑了或无奈自嘲',
  托腮: '发呆、思考、期待或歪头卖萌的样子',
  菜汪: '呆萌狗头，带点搞笑、卖萌或轻度调侃',
  柴犬: '呆萌狗头/doge 语气，带点开心或调侃',
  滑稽: '意味深长、调侃、使坏或开玩笑的语气',
  阴险: '坏笑、蓄谋已久地逗你玩或得意小算盘',
  坏笑: '调皮、得意、捉弄你或开玩笑的语气',
  斜眼笑: '懂的都懂、暗戳戳调侃或小得意',
  偷笑: '捂嘴偷乐、暗自开心或偷偷得意',
  得意: '洋洋得意、求夸奖或小骄傲',
  沧桑: '疲惫、被生活/学习折磨到沧桑的无力感',
  枯了: '累瘫了、精力耗尽、整个人蔫了',
  熬夜: '顶着黑眼圈熬夜、又困又不想睡',
  白眼: '无语、嫌弃或开玩笑式翻白眼',
  嫌弃: '开玩笑地表示有点嫌弃或嘴硬吐槽',
  撇嘴: '不太服气、小委屈、不太开心或嘴硬',
  委屈: '可怜巴巴、求安慰或撒娇装委屈',
  可怜: '眼巴巴求心疼、撒娇示弱',
  泪奔: '夸张地委屈/崩溃/感动到飙泪',
  大哭: '夸张式哭唧唧吐槽或求安慰',
  发呆: '放空、愣神、有点懵',
  惊讶: '吃惊、没想到',
  调皮: '吐舌头搞怪、开玩笑逗人',
  害羞: '不好意思、脸红、被夸或被撩到',
  尴尬: '有点社死、不知所措或不好意思',
  抠鼻: '漫不经心、假装不在意或轻度吐槽',
  鼓掌: '捧场、夸奖、喝彩（有时带一点调侃捧场）',
  亲亲: '亲昵、撒娇、喜欢或感谢',
  比心: '表达喜欢、感谢、开心或比心回应',
  抱抱: '求安慰、给拥抱、撒娇贴近',
  贴贴: '亲近黏人、撒娇蹭蹭',
  撒花: '开心庆祝、好耶、欢呼',
  点赞: '认可、夸赞、干得漂亮',
  赞: '认可、夸赞、很棒',
  崇拜: '星星眼夸赞、觉得对方好厉害',
  期待: '亮晶晶地期待、满怀盼头',
  无眼笑: '眯眼开心大笑、单纯乐呵',
  敬礼: '收到、遵命、调皮地表示服从或致敬',
  思考: '托下巴琢磨、认真想一想或轻微怀疑',
  疑问: '满头问号、没听懂或表示疑惑',
  嘘: '小声点、保密、悄悄话',
  闭嘴: '装作不说、忍住吐槽或封口',
  发怒: '生气、抓狂或气鼓鼓吐槽',
  吐血: '夸张式崩溃、无语或累到不行',
  晕: '头大、绕晕了、太离谱',
  衰: '倒霉、无奈、丧气',
  玫瑰: '送花表示喜欢、感谢或浪漫友好（不是真的递真花）',
  咖啡: '提神、休闲、慢聊或打工人日常（不是真的递咖啡）',
  啤酒: '干杯、庆祝、放松（不是真的在喝酒）',
  菜刀: '开玩笑地“威胁”或假装凶一下（纯玩笑语气）',
  炸弹: '夸张地表示炸裂、气炸了或要出大事',
  加油: '打气、鼓励',
  抱拳: '客气道谢、佩服或江湖式打招呼',
  祈祷: '拜托了、祈求好运或千万别翻车',
});

const FACE_TAG_RE = /【表情[:：]\s*([^】]+)】/g;

export function extractQqFaceNames(text) {
  if (typeof text !== 'string' || !text.includes('【表情')) return [];
  const names = [];
  const seen = new Set();
  for (const match of text.matchAll(FACE_TAG_RE)) {
    const raw = String(match[1] ?? '').trim();
    if (!raw || seen.has(raw)) continue;
    seen.add(raw);
    names.push(raw);
  }
  return names;
}

export function buildQqFaceHint(text) {
  const allNames = extractQqFaceNames(text);
  if (allNames.length === 0) return null;
  const knownNames = allNames.filter((name) => Object.hasOwn(QQ_FACE_GLOSSARY, name));
  const hasUnknown = knownNames.length < allNames.length;
  if (knownNames.length === 0) {
    return '【QQ 表情语境提示】用户本条消息附带了【表情: ...】格式的 QQ 默认小黄脸表情（非字面文字）。请仅把它当作情绪和语气自然结合上下文接话，严禁望文生义把表情名字当成现实里真的在做的事或物品！';
  }
  const parts = knownNames.map((name) => `「${name}」＝${QQ_FACE_GLOSSARY[name]}`);
  const unknownNote = hasUnknown ? '，另外还包含其他词典外【表情: ...】小黄脸表情标签' : '';
  return `【QQ 表情语境提示】用户本条消息附带了 QQ 默认小黄脸：${parts.join('；')}${unknownNote}。请把它们当作情绪和语气自然结合上下文接话，严禁望文生义把表情名字当成现实里真的在做的事或物品！`;
}
