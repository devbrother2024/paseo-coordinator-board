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
import { searchSkills } from '../shared/skill-reference';
test('ranks exact, prefix, token, substring and description matches', () => {
  const skills = [{name:'android-fleet',description:''},{name:'fleet',description:''},{name:'myfleet',description:''},{name:'other',description:'Fleet support'},{name:'fleet-tools',description:''},{name:'unrelated',description:''}];
  expect(searchSkills(skills,'FLEET').map(s=>s.name)).toEqual(['fleet','fleet-tools','android-fleet','myfleet','other']);
  expect(searchSkills(skills,'leet',2)).toHaveLength(2);
  expect(searchSkills(skills,'missing')).toEqual([]);
});
import { highlightSkill, rememberSkill } from '../shared/skill-reference';
test('highlights every case-insensitive occurrence and ranks recent ties', () => {
  expect(highlightSkill('Fleet fleet','fleet')).toEqual([{text:'Fleet',match:true},{text:' ',match:false},{text:'fleet',match:true}]);
  expect(rememberSkill(['a','b'],'b')).toEqual(['b','a']);
  expect(searchSkills([{name:'a-fleet',description:''},{name:'b-fleet',description:''}], 'fleet',8,['b-fleet']).map(s=>s.name)).toEqual(['b-fleet','a-fleet']);
});
