import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const TMP = fileURLToPath(new URL('../../.tmp/', import.meta.url));

export async function scratch(name: string): Promise<string> {
  await mkdir(TMP, { recursive: true });
  return await mkdtemp(join(TMP, `${name}-`));
}

export async function put(root: string, path: string, text: string): Promise<void> {
  const at = join(root, path);
  await mkdir(join(at, '..'), { recursive: true });
  await writeFile(at, text, 'utf8');
}

export async function remove(root: string): Promise<void> {
  await rm(root, { recursive: true, force: true });
}
