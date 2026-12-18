import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { CONTRACT_ERROR_VARIANTS, mapContractError } from './soroban.js';

const contract = new URL('../../../../contracts/keylease-core/src/lib.rs', import.meta.url);
const tests = new URL('../../../../contracts/keylease-core/src/test.rs', import.meta.url);
describe('contract error ABI coverage', () => {
  it('keeps the numeric CLI table synchronized with the Rust enum and real triggering tests', () => {
    const source = readFileSync(contract, 'utf8');
    const body = /pub enum Error \{([\s\S]*?)\n\}/.exec(source)![1]!;
    const variants = Object.fromEntries([...body.matchAll(/^\s*(\w+) = (\d+),/gm)].map(match => [match[1], Number(match[2])]));
    expect(CONTRACT_ERROR_VARIANTS).toEqual(variants);
    const triggered = Object.fromEntries([...readFileSync(tests, 'utf8').matchAll(/assert_contract_code!\(\s*(\w+),\s*(\d+),/g)].map(match => [match[1], Number(match[2])]));
    expect(triggered).toEqual(variants);
    for (const code of Object.values(variants)) {
      expect(mapContractError(code).message).not.toContain('unknown contract error');
      expect(mapContractError(code).nextStep.length).toBeGreaterThan(10);
    }
    expect(mapContractError(999).message).toContain('unknown contract error');
  });
});
