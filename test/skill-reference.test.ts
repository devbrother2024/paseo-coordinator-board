import { expect, test } from 'bun:test';
import { skillPrefix, insertSkill } from '../shared/skill-reference';
test('recognizes references at the cursor', () => {
  expect(skillPrefix('do $uns then test', 7)).toBe('uns');
  expect(skillPrefix('$')).toBe('');
  expect(skillPrefix('foo$bar')).toBeUndefined();
});
test('preserves text on both sides and replaces suffix', () => {
  expect(insertSkill('do $uns then test','unslop',7)).toBe('do $unslop then test');
  expect(insertSkill('do $unsxxx then test','unslop',7)).toBe('do $unslop then test');
  expect(insertSkill('no reference','unslop')).toBe('no reference');
});
