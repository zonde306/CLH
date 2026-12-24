import test from 'node:test';
import assert from 'node:assert/strict';
import { parseScript, cleanAdvText } from '../src/script.ts';
import { decodeUuid } from '../src/source.ts';

test('cleanAdvText strips ruby and inline tags', () => {
  assert.equal(cleanAdvText('<r=とうか>桃香</r> 「こんにちは」'), '桃香 「こんにちは」');
});

test('decodeUuid decodes Cocos compressed uuid', () => {
  const id = decodeUuid('12345678-abcd-4000-8000-000000000001'.replace(/-/g, ''));
  assert.match(id, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
});

test('parseScript restores stands, mirror, highlight, overlay semantics and voices', () => {
  const raw = [
    '//【１章】第２話',
    '@def 桃香 1001001_',
    '@def SVP sound/voice/adv/1101001/',
    '@@fade bg 1 500 0',
    '@set bg 0 adv/bg/advbg_100101',
    '@set chara 0 $[桃香]1 1 2 // コメント',
    '@pos chara 0 -250 0',
    '@scale chara 0 -1000 1000 0',
    '@set chara 1 1007001_1 1 1',
    '@highlight 0',
    '@playAutoVo 【桃香】',
    '桃香 「はじめまして」',
    '@overlayOut 300 0 0 0',
    '@overlayIn 300 0 0 0',
    '@fv - 1007001_1 1 5 10 20',
    '<r=ももか>桃香</r> 「二回目です」',
    '@fv - - 0 0 0',
    '@set chara 2 $[桃香]2 0 0',
    '旁白文本'
  ].join('\n');
  const parsed = parseScript(raw, new Map(), { voice: () => true });
  assert.equal(parsed.titleComment, '第1章 第2話');
  assert.equal(parsed.lines.length, 3);
  const [l0, l1, l2] = parsed.lines;
  assert.equal(l0.speaker, '桃香');
  assert.equal(l0.text, 'はじめまして');
  assert.equal(l0.bgs.length, 1);
  assert.equal(l0.stands.length, 2);
  assert.equal(l0.stands[0].scaleX, -1);
  assert.equal(l0.stands[0].dim, 1);
  assert.equal(l0.stands[1].dim, 0.5);
  assert.ok(l0.voice.includes('adv/'));
  assert.equal(l1.fade, 0); // overlayIn -> reveal scene
  assert.equal(l1.speakerFace?.asset, '1007001_1');
  assert.equal(l1.speakerFace?.emotionId, '5');
  assert.equal(l1.speaker, '桃香'); // ruby speaker
  assert.equal(l2.stands.length, 3); // 保留既有立绘并新增第3个槽位
  assert.equal(l2.speakerFace, null);
  assert.equal(l2.text, '旁白文本');
});

test('script with no dialogue returns zero lines safely', () => {
  assert.equal(parseScript('@set bg 0 adv/bg/1\n@@fv\n', new Map()).lines.length, 0);
});



test('blocking @@ commands, title cards, cinema bars and overlay curtains follow official end-state', () => {
  const src = [
    '@title 第1章 桃園の誓い',
    '@@titleOn 1',
    '@@overlayOut 500 0 0 0',
    '@@set bg 0 adv/bg/black',
    '@@fade bg 0 500 255',
    '@@set bg 1 adv/bg/room',
    '@@fade bg 1 500 255',
    '@@overlayIn 500',
    '台詞その一',
    '',
    '@cineSco 1 100 0',
    '@shake 20 1000 500',
    '@@titleOn 0',
    '@titleOut',
    '@@overlayIn 500',
    '@@fade bg 1 300 0',
    '次の台詞',
    ''
  ].join('\n');
  const parsed = parseScript(src);
  assert.equal(parsed.lines.length, 2);
  const a = parsed.lines[0];
  assert.equal(a.caption, '第1章 桃園の誓い');
  assert.equal(a.titleCard, true);
  assert.equal(a.fade, 0);
  const slot1InA = a.bgs.find(bg => bg.layer === '1' && bg.key === 'bg:1');
  assert.equal(slot1InA?.path, 'adv/bg/room');
  assert.equal(slot1InA?.alpha, 255);
  const b = parsed.lines[1];
  assert.equal(b.text, '次の台詞');
  assert.equal(b.titleCard, false);
  assert.equal(b.caption, '');
  assert.equal(b.cine, true);
  assert.equal(b.shakeId, 1);
  assert.equal(b.fade, 0);
  assert.equal(b.bgs.find(bg => bg.layer === '1'), undefined);
});


test('transient location title cards shown between commands attach to next dialogue', () => {
  const src = [
    '@@titleOn 1',
    '@@title <r=しょく>蜀</r>・<r=せいと>成都</r>の近郊',
    '@wait 1000',
    '@@titleOut',
    '@@titleOn 0',
    '桃香 「ここが成都だね」',
    ''
  ].join('\n');
  const p = parseScript(src);
  assert.equal(p.lines.length, 1);
  assert.equal(p.lines[0].caption, '蜀・成都の近郊');
  assert.equal(p.lines[0].titleCard, true);
  assert.equal(p.lines[0].titleCardTransient, true);
});
