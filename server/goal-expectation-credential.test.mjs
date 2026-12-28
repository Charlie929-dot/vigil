import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  ensureServerIdentity,
  signGoalExpectationCredential,
  verifyGoalExpectationCredentialToken,
} from './crypto.mjs';
import { decodeGoalExpectationCredential } from './policy.mjs';
import { GOAL_ALLOWANCE_TOKEN_MAX_LENGTH } from './limits.js';
import { verifyGoalExpectationCredentialWeb } from '../src/engine/crypto';

const identity = ensureServerIdentity(fs.mkdtempSync(path.join(os.tmpdir(), 'vigil-gec-')));

describe('goal expectation credential token', () => {
  it('round-trips multiple apps and domains with a child goalId containing a colon', async () => {
    const credential = signGoalExpectationCredential(identity, {
      goalId: '11111111-1111-1111-1111-111111111111:abcd1234',
      apps: ['Code.exe', 'code', 'obsidian'],
      domains: ['https://www.MOOC.example/a', 'docs.example'],
    });
    expect(credential).toMatchObject({
      goalId: '11111111-1111-1111-1111-111111111111:abcd1234',
      apps: ['code', 'obsidian'],
      domains: ['docs.example', 'mooc.example'],
    });
    expect(verifyGoalExpectationCredentialToken(identity.publicKeyPem, credential.token).ok).toBe(true);
    const web = await verifyGoalExpectationCredentialWeb(identity.publicKeyPem, credential.token);
    expect(web).toMatchObject({ id: credential.id, apps: ['code', 'obsidian'], domains: ['docs.example', 'mooc.example'] });
  });

  it('rejects tampering, wrong key, malformed payloads, and oversized tokens', async () => {
    const credential = signGoalExpectationCredential(identity, { goalId: 'g1', apps: ['code'], domains: [] });
    const tampered = credential.token.replace('goal1:', 'goal1:x');
    expect(verifyGoalExpectationCredentialToken(identity.publicKeyPem, tampered).ok).toBe(false);
    expect(verifyGoalExpectationCredentialToken(identity.publicKeyPem, 'goal1:notbase64:sig').ok).toBe(false);
    expect(verifyGoalExpectationCredentialToken(identity.publicKeyPem, 'x'.repeat(GOAL_ALLOWANCE_TOKEN_MAX_LENGTH + 1)).ok).toBe(false);
    expect(await verifyGoalExpectationCredentialWeb(identity.publicKeyPem, 'goal1:abc:def')).toBeNull();
    expect(() => signGoalExpectationCredential(identity, { goalId: 'g1', apps: ['chrome'], domains: [] })).toThrow();
    expect(() => signGoalExpectationCredential(identity, { goalId: 'g1', apps: [], domains: [] })).toThrow();
  });

  it('fits 16 max-length domains and 16 apps under the token limit', () => {
    const domain = `${'a'.repeat(63)}.${'b'.repeat(63)}.${'c'.repeat(63)}.${'d'.repeat(61)}`;
    expect(domain.length).toBe(253);
    const credential = signGoalExpectationCredential(identity, {
      goalId: 'g-max',
      apps: Array.from({ length: 16 }, (_, i) => `app${i}`),
      domains: Array.from({ length: 16 }, (_, i) => `${'a'.repeat(59)}${String(i).padStart(2, '0')}.${'b'.repeat(63)}.${'c'.repeat(63)}.${'d'.repeat(60)}`),
    });
    expect(credential.token.length).toBeLessThanOrEqual(GOAL_ALLOWANCE_TOKEN_MAX_LENGTH);
    expect(verifyGoalExpectationCredentialToken(identity.publicKeyPem, credential.token).ok).toBe(true);
  });
});
