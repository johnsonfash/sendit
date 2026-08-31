/** Random, non-identifying display names + emoji for peers. */

const ADJECTIVES = [
  'Brave', 'Calm', 'Quiet', 'Swift', 'Bright', 'Clever', 'Gentle', 'Bold',
  'Lucky', 'Merry', 'Noble', 'Proud', 'Quick', 'Sunny', 'Witty', 'Zesty',
  'Amber', 'Cosmic', 'Dapper', 'Eager', 'Fuzzy', 'Golden', 'Humble', 'Jolly',
] as const;

const ANIMALS = [
  'Fox', 'Owl', 'Otter', 'Turtle', 'Octopus', 'Falcon', 'Badger', 'Heron',
  'Lynx', 'Manta', 'Newt', 'Panda', 'Quail', 'Raven', 'Seal', 'Tapir',
  'Urchin', 'Viper', 'Walrus', 'Yak', 'Zebra', 'Gecko', 'Ibis', 'Koala',
] as const;

const EMOJI = [
  '🦊', '🦉', '🦦', '🐢', '🐙', '🦅', '🦡', '🕊️',
  '🐆', '🐠', '🦎', '🐼', '🐦', '🐦‍⬛', '🦭', '🦛',
  '🪸', '🐍', '🦭', '🐂', '🦓', '🦎', '🦩', '🐨',
] as const;

/** 64-emoji table for the short authentication string (SAS). Fixed order — do not edit. */
export const SAS_EMOJI = [
  '🍉', '🚀', '🐝', '🌙', '🔥', '🌊', '🍄', '⚡',
  '🎈', '🌵', '🐳', '🍊', '🎸', '🧊', '🌻', '🦋',
  '🍇', '🛸', '🐧', '☂️', '🎯', '🧲', '🍺', '🪐',
  '🌈', '🐘', '🍩', '🎺', '🪁', '🧿', '🌴', '🦴',
  '🍒', '🚂', '🐌', '💎', '🎃', '🪵', '🍋', '🛎️',
  '🌟', '🐫', '🍕', '🎻', '🪀', '🧭', '🌲', '🦷',
  '🍓', '🚁', '🐞', '🔔', '🎁', '🪶', '🍌', '🛴',
  '☀️', '🐊', '🍔', '🥁', '🎲', '🔮', '🌳', '🦖',
] as const;

const pick = <T,>(arr: readonly T[], n: number): T => arr[n % arr.length]!;

/** Deterministic name from a peer id, so the same device always looks the same. */
export function nameFor(seed: string): { name: string; emoji: string } {
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < seed.length; i++) {
    h1 = Math.imul(h1 ^ seed.charCodeAt(i), 0x01000193) >>> 0;
    h2 = Math.imul(h2 + seed.charCodeAt(i), 0x85ebca6b) >>> 0;
  }
  const a = pick(ADJECTIVES, h1);
  const b = pick(ANIMALS, h2);
  return { name: `${a} ${b}`, emoji: pick(EMOJI, h2) };
}
