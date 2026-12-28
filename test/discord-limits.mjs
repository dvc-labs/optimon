import assert from 'node:assert/strict';
import { FOOTER } from '../dist/embeds.js';

/** Discord's embed limits: https://discord.com/developers/docs/resources/message#embed-object-embed-limits */
export const LIMITS = {
  title: 256,
  description: 4096,
  fields: 25,
  fieldName: 256,
  fieldValue: 1024,
  footer: 2048,
  total: 6000,
};

/** Asserts that an embed builder or payload fits every Discord limit and shares the footer. */
export function assertDiscordEmbed(embed, label = 'embed') {
  const payload = typeof embed.toJSON === 'function' ? embed.toJSON() : embed;
  assert.equal(payload.footer?.text, FOOTER, `${label}: shared footer`);
  assert.ok(payload.timestamp, `${label}: timestamp`);
  assert.ok(payload.title && payload.title.length <= LIMITS.title, `${label}: title length`);
  assert.ok(!payload.title.startsWith('Optimon ·'), `${label}: no repeated brand prefix`);
  assert.equal(payload.author, undefined, `${label}: no author line`);
  if (payload.description !== undefined)
    assert.ok(
      payload.description.length >= 1 && payload.description.length <= LIMITS.description,
      `${label}: description length`,
    );
  const fields = payload.fields ?? [];
  assert.ok(fields.length <= LIMITS.fields, `${label}: ${fields.length} fields`);
  let total =
    payload.title.length + (payload.description?.length ?? 0) + payload.footer.text.length;
  for (const field of fields) {
    assert.ok(field.name.length >= 1 && field.name.length <= LIMITS.fieldName, `${label}: name`);
    assert.ok(
      field.value.length >= 1 && field.value.length <= LIMITS.fieldValue,
      `${label}: field "${field.name}" has ${field.value.length} characters`,
    );
    total += field.name.length + field.value.length;
  }
  assert.ok(total <= LIMITS.total, `${label}: ${total} characters in total`);
  return payload;
}

export function field(payload, name) {
  const found = payload.fields.find((item) => item.name === name);
  assert.ok(found, `missing field "${name}" in ${payload.fields.map((f) => f.name).join(', ')}`);
  return found.value;
}

/** Field values with no-break spaces turned into plain ones, for readable assertions. */
export function plain(text) {
  return text.replaceAll('\u00a0', ' ');
}
