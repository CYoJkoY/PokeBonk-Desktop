import { expect, test } from 'bun:test';
import { langOf, tips, tr } from '../src/text';

test('every language the game can report has shell texts and tips', () => {
  for (const tag of ['es', 'en', 'pt-BR', 'fr', 'ja', 'zh-CN', 'zh-TW', 'ko', 'ru', 'de', 'it-IT']) {
    const l = langOf(tag);
    expect(tr(l, 'quitTitle')).not.toContain('{');
    expect(tips(l).length).toBeGreaterThan(0);
  }
});

test('Italian is detected and unknown languages fall back to English', () => {
  expect(langOf('it')).toBe('it');
  expect(langOf('it-IT')).toBe('it');
  expect(langOf('xx')).toBe('en');
  expect(tips('it')).toHaveLength(tips('en').length);
});
