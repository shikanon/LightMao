import { execFileSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Run the same pixel painter as the firmware. No photo asset is packaged.
const frame = `#include "paint.h"
#include <stdio.h>
static unsigned pixels[52][54];
void rect(canvas_t d,int x,int y,int w,int h,unsigned color) {
  for(int j=y;j<y+h;j++) for(int i=x;i<x+w;i++) {
    if(j>=0 && j<52 && i>=0 && i<54) pixels[j][i]=color;
  }
}
int main(void) {
  for (int p=0;p<3;p++) {
    for (int y=0;y<52;y+=BAND) portrait((canvas_t){.top=y},0,0,1,p,0,false);
    for(int y=0;y<52;y++) for(int x=0;x<54;x++) printf("%06x ", pixels[y][x]);
  }
}`;

export async function syncCardAvatar(root) {
  const main = join(root, 'firmware/main');
  const dir = await mkdtemp(join(tmpdir(), 'lmc-portrait-'));
  const bin = join(dir, 'paint');
  try {
    execFileSync(
      'cc',
      ['-I', main, '-I', join(main, 'link'), '-o', bin, join(main, 'portrait.c'), '-x', 'c', '-'],
      { input: frame },
    );
    const pixels = execFileSync(bin, { encoding: 'utf8' }).trim().split(' ');
    const n = 54 * 52;
    if (pixels.length !== n * 3) throw Error('Invalid card sprite');
    const alphabet = '.abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
    const palette = ['000000/000000/000000'];
    const rows = Array.from({ length: 52 }, (_, y) => {
      let row = '';
      for (let x = 0; x < 54; x++) {
        const i = y * 54 + x;
        const key = [pixels[i], pixels[i + n], pixels[i + n + n]].join('/');
        if (!palette.includes(key)) palette.push(key);
        if (palette.length > alphabet.length) throw Error('Too many card colors');
        row += alphabet[palette.indexOf(key)];
      }
      return row;
    });
    const colors = palette
      .map((key, i) => {
        const values = [...new Set(key.split('/'))];
        return (
          '  ' +
          alphabet[i] +
          ': ' +
          JSON.stringify(values.length === 1 ? values[0] : key.split('/')) +
          ','
        );
      })
      .slice(1);
    const data = [
      '// Generated from firmware/main/portrait.c by scripts/build-card.mjs --sync-card.',
      'export const pixels = [',
      ...rows.map((row) => "  '" + row + "',"),
      '];',
      'export const colors: Record<string, string | string[]> = {',
      ...colors,
      '};',
      '',
    ].join('\n');
    await writeFile('apps/web/src/features/card-portrait.ts', data);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
