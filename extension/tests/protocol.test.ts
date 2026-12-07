import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { encodeResultsEnvelope, utf8ByteLength } from '../src/protocol/encoder';
import { parseGcbMessage } from '../src/protocol/parser';
import { MAX_TURN_PAYLOAD_BYTES, ResultsEnvelopeSchema } from '../src/protocol/schemas';

interface SharedContractFixtures {
  protocolVersion: number;
  maxFrameBytes: number;
  maxCallsPerRound: number;
  errorCodes: string[];
  validEnvelopes: Array<{
    name: string;
    expectedSession: string;
    expectedRequest: string;
    expectedRound: number;
    markdown: string;
    expectedType: 'calls' | 'done' | 'ask';
  }>;
  invalidEnvelopes: Array<{
    name: string;
    expectedSession: string;
    expectedRequest: string;
    expectedRound: number;
    markdown: string;
    expectedErrorCode?: string;
    expectedPlainText?: boolean;
  }>;
}

describe('GCB/1 Protocol Parser & Shared Contract Fixtures', () => {
  const fixturePath = resolve(__dirname, '../../shared/fixtures/contract-cases.json');
  const fixtures = JSON.parse(readFileSync(fixturePath, 'utf-8')) as SharedContractFixtures;

  it('passes all shared valid envelope cases identically to Rust contract', () => {
    for (const tc of fixtures.validEnvelopes) {
      const res = parseGcbMessage(tc.markdown, {
        session: tc.expectedSession,
        request: tc.expectedRequest,
        round: tc.expectedRound,
      });
      expect(res.kind, `case ${tc.name}`).toBe('envelope');
      if (res.kind === 'envelope') {
        expect(res.envelope.type).toBe(tc.expectedType);
      }
    }
  });

  it('rejects or safely classifies all shared invalid envelope cases', () => {
    for (const tc of fixtures.invalidEnvelopes) {
      const res = parseGcbMessage(tc.markdown, {
        session: tc.expectedSession,
        request: tc.expectedRequest,
        round: tc.expectedRound,
      });

      if (tc.expectedPlainText) {
        expect(res.kind, `case ${tc.name} should not execute`).toBe('plain_text');
      } else {
        expect(res.kind, `case ${tc.name} should fail validation`).toBe('error');
        if (res.kind === 'error') {
          expect(res.error.code).toBe(tc.expectedErrorCode);
        }
      }
    }
  });

  it('never executes raw JSON embedded in ordinary text without a standalone gcb fence', () => {
    const proseWithJson =
      '你可以参考下面的结构： {"v":1,"type":"calls","session":"s1","request":"r1","round":1,"calls":[{"id":"c1","name":"project_info","args":{}}]}';
    const res = parseGcbMessage(proseWithJson, { session: 's1', request: 'r1', round: 1 });
    expect(res.kind).toBe('plain_text');
  });

  it('enforces the 48 KiB single-turn budget without ever truncating JSON syntax', () => {
    const hugeLines = Array.from({ length: 2000 }, (_, i) => `const line_${i} = "${'x'.repeat(40)}";`).join('\n');
    const { formattedMessage, envelope } = encodeResultsEnvelope({
      session: 's1',
      request: 'r1',
      round: 1,
      nextRequest: 'r2',
      nextRound: 2,
      results: [
        {
          id: 'c1',
          ok: true,
          data: {
            files: [
              {
                path: 'src/large.ts',
                text: hugeLines,
                hash: 'sha256:123',
                startLine: 1,
                endLine: 2000,
                totalLines: 2000,
                truncated: false,
              },
            ],
          },
        },
      ],
    });

    const match = formattedMessage.match(/```gcb\n([\s\S]+)\n```/);
    expect(match).not.toBeNull();
    const rawJson = match![1]!;
    expect(utf8ByteLength(rawJson)).toBeLessThanOrEqual(MAX_TURN_PAYLOAD_BYTES);

    const reparsed = JSON.parse(rawJson);
    expect(ResultsEnvelopeSchema.safeParse(reparsed).success).toBe(true);
    expect((envelope.results[0]?.data?.files as Array<{ truncated: boolean }>)[0]?.truncated).toBe(
      true,
    );
  });
});
