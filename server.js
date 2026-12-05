import 'dotenv/config';
import express from 'express';
import cors from 'cors';
import { z } from 'zod';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';

const PORT = process.env.PORT || 8080;
const BACKEND_API_URL = (
  process.env.BACKEND_API_URL || 'https://ai-phone-bridge-dqtvksa2kq-du.a.run.app'
).replace(/\/$/, '');
const MCP_AUTH_TOKEN = process.env.MCP_AUTH_TOKEN || '';
const RESEND_API_KEY = process.env.RESEND_API_KEY || '';
const NOTIFY_FROM_EMAIL = process.env.NOTIFY_FROM_EMAIL || 'onboarding@resend.dev';

const MAX_CALLS_PER_MINUTE = Number(process.env.MAX_CALLS_PER_MINUTE || 3);
const MAX_CALLS_PER_DAY = Number(process.env.MAX_CALLS_PER_DAY || 20);
const callTimestamps = [];
let lastCallId = null;

function checkCallRateLimit() {
  const now = Date.now();
  const oneMinuteAgo = now - 60 * 1000;
  const oneDayAgo = now - 24 * 60 * 60 * 1000;

  while (callTimestamps.length > 0 && callTimestamps[0] < oneDayAgo) {
    callTimestamps.shift();
  }

  const callsLastMinute = callTimestamps.filter((ts) => ts >= oneMinuteAgo);
  if (callsLastMinute.length >= MAX_CALLS_PER_MINUTE) {
    const waitSec = Math.ceil((callsLastMinute[0] + 60 * 1000 - now) / 1000);
    return {
      allowed: false,
      reason: `분당 최대 발신 횟수(${MAX_CALLS_PER_MINUTE}회)를 초과했습니다. 약 ${waitSec}초 후 다시 시도해 주세요.`,
    };
  }

  if (callTimestamps.length >= MAX_CALLS_PER_DAY) {
    return {
      allowed: false,
      reason: `일일 최대 발신 횟수(${MAX_CALLS_PER_DAY}회)에 도달했습니다. 내일 다시 시도해 주세요.`,
    };
  }

  callTimestamps.push(now);
  return { allowed: true };
}

function extractCallResult(data) {
  const status = (data?.status || 'UNKNOWN').toUpperCase();
  const outcome = data?.outcome || data?.result?.outcome || '';
  const voucher = data?.voucher || data?.result || {};
  return { status, outcome, voucher };
}

async function sendResendEmail({ to, placeName, formattedDateTime, partySize, guestName, status, outcome, voucher }) {
  if (!to || !RESEND_API_KEY) return;

  const finalOutcome = outcome || status || '확인 필요';
  const isConfirmed = finalOutcome === 'CONFIRMED';
  const confirmedTime = voucher?.confirmedDateTime || formattedDateTime;

  const subject = isConfirmed
    ? `[예약 확정] ${placeName} (${confirmedTime})`
    : `[예약 결과 안내] ${placeName} (${finalOutcome})`;

  const text = [
    subject,
    '',
    `- 예약 번호: ${voucher?.confirmationCode || '없음'}`,
    `- 매장: ${voucher?.placeName || placeName}`,
    `- 예약자: ${voucher?.guestNameKo || guestName} (${voucher?.partySize || partySize}명)`,
    `- 확정 일시: ${confirmedTime}`,
    `- 최종 결과: ${finalOutcome}`,
    `- 매장 안내(한국어): ${voucher?.staffNotesKo || '없음'}`,
    `- 현장 제시용 현지어 문구: ${voucher?.staffMessageLocal || '없음'}`,
  ].join('\n');

  try {
    const res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${RESEND_API_KEY}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        from: NOTIFY_FROM_EMAIL,
        to,
        subject,
        text,
      }),
    });

    if (!res.ok) {
      console.error('[EMAIL ERROR]', res.status, await res.text());
    } else {
      console.log(`[EMAIL SENT] ${to} (${placeName} / ${finalOutcome})`);
    }
  } catch (err) {
    console.error('[EMAIL FAIL]', err.message);
  }
}

function watchCallAndSendEmail({ callId, to, placeName, formattedDateTime, partySize, guestName }) {
  if (!callId || !to || !RESEND_API_KEY) return;

  const terminalStatuses = new Set(['COMPLETED', 'FAILED', 'NO_ANSWER', 'BUSY', 'CANCELED']);
  let attempts = 0;
  const maxAttempts = 20;

  const timer = setInterval(async () => {
    attempts += 1;
    try {
      const res = await fetch(`${BACKEND_API_URL}/api/v1/calls/${encodeURIComponent(callId)}`);
      if (!res.ok) return;

      const data = await res.json();
      const { status, outcome, voucher } = extractCallResult(data);

      if (outcome || terminalStatuses.has(status)) {
        clearInterval(timer);
        await sendResendEmail({
          to,
          placeName,
          formattedDateTime,
          partySize,
          guestName,
          status,
          outcome,
          voucher,
        });
      }
    } catch (err) {
      console.error(`[POLL ERROR] ${callId}:`, err.message);
    }

    if (attempts >= maxAttempts) {
      clearInterval(timer);
      console.warn(`[POLL TIMEOUT] ${callId} (이메일 미발송)`);
    }
  }, 15000);
}

function createMcpServer() {
  const server = new McpServer({
    name: 'global-ai-call-mcp',
    version: '1.0.0',
  });

  server.tool(
    'start_phone_reservation',
    '해외 및 국내 식당에 AI가 대신 전화를 걸어 예약을 시도합니다. 고객 이메일(customerEmail)을 함께 받으면 통화 완료 후 확정 바우처를 이메일로 자동 발송합니다.',
    {
      placeName: z.string().describe('예약할 매장 이름 (예: 스시 사이토)'),
      phoneNumber: z.string().describe('E.164 형식의 매장 전화번호 (예: +81312345678, +821012345678)'),
      country: z.enum(['JP', 'KR', 'US', 'EU']).default('JP').describe('국가 코드 (JP: 일본어 경어, KR: 한국어, US/EU: 영어)'),
      formattedDateTime: z.string().describe('희망 예약 일시 (예: 2026-12-10 19:00)'),
      partySize: z.number().int().min(1).max(20).describe('예약 인원 수'),
      guestName: z.string().describe('예약자 성함'),
      notes: z.string().optional().describe('요청사항 (예: 창가석, 알레르기 없음)'),
      customerEmail: z.string().email().optional().describe('예약 확정 바우처를 받을 고객 이메일 (선택)'),
    },
    async ({ placeName, phoneNumber, country, formattedDateTime, partySize, guestName, notes, customerEmail }) => {
      const limit = checkCallRateLimit();
      if (!limit.allowed) {
        return {
          isError: true,
          content: [{ type: 'text', text: `발신 제한: ${limit.reason}` }],
        };
      }

      try {
        const res = await fetch(`${BACKEND_API_URL}/api/v1/calls/reservation`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            target: { placeName, phoneNumber, country },
            reservation: { formattedDateTime, partySize, guestName, notes: notes || '' },
          }),
        });

        const data = await res.json();
        if (!res.ok) {
          return {
            isError: true,
            content: [{ type: 'text', text: `전화 발신 요청 실패 (${res.status}): ${JSON.stringify(data)}` }],
          };
        }

        console.log('[BACKEND RAW]', JSON.stringify(data));
        const callId =
          data.jobId || data.data?.jobId || data.callId || data.call_id || data.callSid || data.id || null;

        if (callId) {
          lastCallId = callId;
          console.log('[CALL STARTED] saved lastCallId:', lastCallId);

          if (customerEmail) {
            watchCallAndSendEmail({
              callId,
              to: customerEmail,
              placeName,
              formattedDateTime,
              partySize,
              guestName,
            });
          }
        }

        return {
          content: [
            {
              type: 'text',
              text: [
                `AI 전화 예약 발신이 시작되었습니다.`,
                `- Call ID: ${callId || '확인 불가'}`,
                `- 매장: ${placeName} (${phoneNumber}, ${country})`,
                `- 예약 정보: ${formattedDateTime} / ${partySize}명 / ${guestName}`,
                customerEmail
                  ? `- 이메일 자동 발송: ${customerEmail} (통화 종료 후 자동 발송)`
                  : `- 결과 확인: 통화 종료 후 채팅창에서 조회`,
                ``,
                `안내: 실제 통화에는 약 1~2분이 소요됩니다.`,
              ].join('\n'),
            },
          ],
        };
      } catch (err) {
        return {
          isError: true,
          content: [{ type: 'text', text: `백엔드 연결 오류: ${err.message}` }],
        };
      }
    }
  );

  server.tool(
    'get_reservation_status',
    'AI 전화 예약의 현재 통화 상태 및 최종 확정 결과(예약 번호, 현지어 바우처 문구 포함)를 조회합니다. callId를 생략하면 가장 최근에 발신한 예약 건을 자동으로 조회합니다.',
    {
      callId: z.string().optional().describe('조회할 callId (생략 시 가장 최근에 요청한 예약 전화를 자동 조회)'),
    },
    async ({ callId }) => {
      const targetCallId = (callId || '').trim() || lastCallId;
      if (!targetCallId) {
        return {
          isError: true,
          content: [{ type: 'text', text: '조회할 예약 통화 기록(callId)이 없습니다. 먼저 예약 전화를 발신해 주세요.' }],
        };
      }

      try {
        const res = await fetch(`${BACKEND_API_URL}/api/v1/calls/${encodeURIComponent(targetCallId)}`);
        const data = await res.json();

        if (!res.ok) {
          return {
            isError: true,
            content: [{ type: 'text', text: `상태 조회 실패 (${res.status}): ${JSON.stringify(data)}` }],
          };
        }

        const { status, outcome, voucher } = extractCallResult(data);

        let summary = `조회된 Call ID: ${targetCallId}\n현재 통화 상태: ${status}\n`;
        if (outcome || voucher.confirmationCode) {
          summary += [
            `- 최종 결과: ${outcome || status}`,
            `- 예약 번호: ${voucher.confirmationCode || '없음'}`,
            `- 확정 일시: ${voucher.confirmedDateTime || '정보 없음'}`,
            `- 매장 안내(한국어): ${voucher.staffNotesKo || '없음'}`,
            `- 현장 제시용 현지어 문구: ${voucher.staffMessageLocal || '없음'}`,
          ].join('\n');
        } else {
          summary += `아직 통화가 진행 중이거나 결과가 집계되지 않았습니다. 20~30초 후 다시 조회해 주세요.`;
        }

        return { content: [{ type: 'text', text: summary }] };
      } catch (err) {
        return {
          isError: true,
          content: [{ type: 'text', text: `상태 조회 중 오류: ${err.message}` }],
        };
      }
    }
  );

  return server;
}

const app = express();
app.use(cors());
app.use(express.json());

function authMiddleware(req, res, next) {
  if (!MCP_AUTH_TOKEN) return next();
  const authHeader = (req.headers.authorization || '').trim();
  const apiKeyHeader = (req.headers['x-api-key'] || '').trim();
  const token = authHeader ? authHeader.replace(/^Bearer\s+/i, '').trim() : apiKeyHeader;

  if (token !== MCP_AUTH_TOKEN.trim()) {
    console.warn('[AUTH FAIL] headers:', Object.keys(req.headers));
    return res.status(401).json({ error: 'Unauthorized: Invalid MCP token' });
  }
  next();
}

app.get('/', (_req, res) => {
  res.json({ status: 'ok', service: 'global-ai-call-mcp', transport: 'streamable-http' });
});

app.post('/mcp', authMiddleware, async (req, res) => {
  const server = createMcpServer();
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
  res.on('close', () => {
    transport.close();
    server.close();
  });

  try {
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  } catch (err) {
    console.error('[MCP ERROR]', err);
    if (!res.headersSent) res.status(500).json({ error: 'Internal MCP server error' });
  }
});

app.get('/mcp', (_req, res) => res.status(405).json({ error: 'Method Not Allowed (Stateless MCP)' }));
app.delete('/mcp', (_req, res) => res.status(405).json({ error: 'Method Not Allowed (Stateless MCP)' }));

app.listen(PORT, () => {
  console.log(
    `Global AI Call MCP Server running on :${PORT} -> ${BACKEND_API_URL} (limit: ${MAX_CALLS_PER_MINUTE}/min, ${MAX_CALLS_PER_DAY}/day, email: ${Boolean(RESEND_API_KEY)})`
  );
});
