import * as z from 'zod';

export const noControlCharacters = /^[^\p{Cc}]*$/u;
export const maxTags = 10;

const tagKey = /^[a-z][a-z0-9_.-]{0,63}$/;
const encoder = new TextEncoder();

export function byteLength(value: unknown): number {
  return encoder.encode(JSON.stringify(value)).byteLength;
}

export const tagsSchema = z
  .record(z.string().regex(tagKey, 'must be a lowercase key'), z.string().max(256))
  .refine((tags) => Object.keys(tags).length <= maxTags, `must hold at most ${maxTags} tags`)
  .default({});
