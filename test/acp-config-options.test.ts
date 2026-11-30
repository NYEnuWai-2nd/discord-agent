import { describe, expect, test } from 'bun:test';
import { effortOptionFromConfigOptions, modelsFromConfigOptions } from '../src/acp-client.ts';

describe('effortOptionFromConfigOptions', () => {
  test('category=thought_level の select から configId と値の一覧を取り出す', () => {
    const r = effortOptionFromConfigOptions([
      { id: 'model', category: 'model', type: 'select', options: [{ value: 'a/x' }] },
      { id: 'effort', category: 'thought_level', type: 'select', currentValue: 'default', options: [{ value: 'low' }, { value: 'high' }, { value: 'default' }] },
    ]);
    expect(r).toEqual({ configId: 'effort', values: ['low', 'high', 'default'] });
  });
  test('該当が無ければ undefined', () => {
    expect(effortOptionFromConfigOptions([{ id: 'mode', category: 'mode', type: 'select', options: [] }])).toBeUndefined();
    expect(effortOptionFromConfigOptions(undefined)).toBeUndefined();
  });
});

describe('modelsFromConfigOptions', () => {
  test('category=model の select からモデル一覧と現在値を取り出す（グループも平らにする）', () => {
    const r = modelsFromConfigOptions([
      { id: 'mode', category: 'mode', type: 'select', currentValue: 'build', options: [{ value: 'build' }] },
      {
        id: 'model',
        category: 'model',
        type: 'select',
        currentValue: 'a/x',
        options: [{ value: 'a/x', name: 'X' }, { group: 'g', name: 'G', options: [{ value: 'b/y' }] }],
      },
    ]);
    expect(r).toEqual({ configId: 'model', available: ['a/x', 'b/y'], current: 'a/x' });
  });

  test('モデルの選択肢が無ければ undefined', () => {
    expect(modelsFromConfigOptions(undefined)).toBeUndefined();
    expect(modelsFromConfigOptions([{ id: 'mode', category: 'mode', type: 'select', options: [] }])).toBeUndefined();
  });
});
