/**
 * Path: protocol/test/conventions.test.ts
 * Used by: pnpm test.
 * Purpose: Rules about the whole protocol that no single schema states: every response has a fixture the Swift client decodes, and stored records carry no version field, since nothing reads an old shape.
 */

import assert from 'node:assert/strict';
import { readdir } from 'node:fs/promises';
import test from 'node:test';

import { z } from 'zod';

const SRC = new URL('../src/', import.meta.url);

/** Every Zod schema a module exports, by name. */
const schemasOf = async (url: URL) =>
  Object.entries(await import(url.href)).flatMap(([key, value]): [string, z.ZodType][] =>
    value instanceof z.ZodType ? [[key, value]] : [],
  );

async function exportedSchemas() {
  const modules = (await readdir(SRC)).filter((name) => name.endsWith('.ts'));

  return new Map((await Promise.all(modules.map((name) => schemasOf(new URL(name, SRC))))).flat());
}

test('every response and receipt schema has a fixture', async () => {
  const fixtures = await readdir(new URL('../fixtures/', import.meta.url));
  const names = [...(await exportedSchemas()).keys()].filter((name) => /(Response|Receipt)$/.test(name));

  assert.ok(names.includes('ListSessionsResponse'), 'the scan finds response schemas');

  for (const name of names) {
    assert.ok(
      fixtures.some((file) => file === `${name}.json` || file.startsWith(`${name}.`)),
      `${name} has no sample in protocol/fixtures/: add it to protocol/test/fixtures.test.ts and run pnpm --filter @cloud-swe/protocol fixtures`,
    );
  }
});

/** The schemas directly inside this one. */
function children(schema: z.core.$ZodType): z.core.$ZodType[] {
  if (schema instanceof z.ZodObject) return Object.values(schema.shape);

  if (schema instanceof z.ZodOptional || schema instanceof z.ZodNullable || schema instanceof z.ZodDefault)
    return [schema.unwrap()];

  if (schema instanceof z.ZodArray) return [schema.element];

  if (schema instanceof z.ZodUnion) return [...schema.options];

  if (schema instanceof z.ZodRecord) return [schema.valueType];

  if (schema instanceof z.ZodPipe) return [schema.in];

  return [];
}

/** Every object key in a schema, nested ones included. */
function keys(schema: z.core.$ZodType, seen = new Set<z.core.$ZodType>()): string[] {
  if (seen.has(schema)) return [];
  seen.add(schema);
  const own = schema instanceof z.ZodObject ? Object.keys(schema.shape) : [];

  return [...own, ...children(schema).flatMap((child) => keys(child, seen))];
}

test('stored records carry no version field', async () => {
  const all = (await schemasOf(new URL('storage.ts', SRC))).flatMap(([, schema]) => keys(schema));

  assert.ok(all.includes('sandboxId'), 'the scan reaches stored record fields');

  const versioned = all.filter((key) => /^(v|version|schemaVersion|.*Version)$/.test(key));

  assert.deepEqual(versioned, [], 'Change a stored record in place; nothing reads an old shape');
});
