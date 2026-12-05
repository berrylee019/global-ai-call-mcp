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

// 요청마다 Stateless MCP 서버 인스턴스 생성 (Cloud Run 스케일링/콜드스타트 안전)
function createMcpServer() {
  const server = new McpServer({
    name: 'global-ai-call-mcp',
    version: '1.0.0',
  });

  // 1. 비동기 AI 전화 예약 시작 Tool
  server.tool(
    'start_phone_reservation',
    '해외 및 국내 식당에 AI가 대신 전화를 걸어 예약을 시도합니다. 비동기 작업이므로 callId를 즉시 반환하며, 1~2분 뒤 get_reservation_status로 결과를 조회해야 합니다.',
    {
      placeName: z.string().describe('예약할 매장 이름 (예: 스시 사이토)'),
      phoneNumber: z.string().describe('E.164 형식의 매장 전화번호 (예: +81312345678, +821012345678)'),
      country: z.enum(['JP', 'KR', 'US', 'EU']).default('JP').describe('국가 코드 (JP: 일본어 경어, KR: 한국어, US/EU: 영어)'),
      formattedDateTime: z.string().describe('희망 예약 일시 (예: 2026-12-10 19:00)'),
      partySize: z.number().int().min(1).max(20).describe('예약 인원 수'),
      guestName: z.string().describe('예약자 성함'),
      notes: z.string().optional().describe('요청사항 (예: 창가석, 알레르기 없음)'),
    },
    async ({ placeName, phoneNumber, country, formattedDateTime, partySize, guestName, notes }) => {
      try {
        const res = await fetch(`${BACKEND_API_URL}/api/v1/calls`, {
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

        const callId = data.callId || data.id;
        return {
          content: [
            {
              type: 'text',
              text: [
                `AI 전화 예약 발신이 시작되었습니다.`,
                `- Call ID: ${callId}`,
                `- 매장: ${placeName} (${phoneNumber}, ${country})`,
                `- 예약 정보: ${formattedDateTime} / ${partySize}명 / ${guestName}`,
                ``,
                `안내: 실제 통화에는 약 1~2분이 소요됩니다. 잠시 후 get_reservation_status 도구에 callId("${callId}")를 넣어 예약 확정 여부와 현지어 확인 문구를 조회해 주세요.`,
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

  // 2. 예약 진행 상태 및 최종 결과 조회 Tool
  server.tool(
    'get_reservation_status',
    'start_phone_reservation으로 시작한 AI 전화 예약의 현재 통화 상태 및 최종 확정 결과(현지어 바우처 문구 포함)를 조회합니다.',
    {
      callId: z.string().describe('start_phone_reservation에서 반환받은 callId'),
    },
    async ({ callId }) => {
      try {
        const res = await fetch(`${BACKEND_API_URL}/api/v1/calls/${encodeURIComponent(callId)}`);
        const data = await res.json();

        if (!res.ok) {
          return {
            isError: true,
            content: [{ type: 'text', text: `상태 조회 실패 (${res.status}): ${JSON.stringify(data)}` }],
          };
        }

        const status = data.status || 'UNKNOWN';
        const result = data.result || {};

        let summary = `현재 통화 상태: ${status}\n`;
        if (result.outcome) {
          summary += [
            `- 최종 결과: ${result.outcome}`,
            `- 확정 일시: ${result.confirmedDateTime || '정보 없음'}`,
            `- 매장 안내(한국어): ${result.staffNotesKo || '없음'}`,
            `- 현장 제시용 현지어 문구: ${result.staffMessageLocal || '없음'}`,
          ].join('\n');
        } else {
          summary += `아직 통화가 진행 중이거나 결과가 집계되지 않았습니다. 20~30초 후 다시 조회해 주세요.`;
        }

        return {
          content: [{ type: 'text', text: summary }],
        };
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

// 선택적 토큰 인증 미들웨어 (PlayMCP 커스텀 헤더 또는 Bearer 토큰 지원)
function authMiddleware(req, res, next) {
  if (!MCP_AUTH_TOKEN) return next();
  const authHeader = req.headers.authorization || '';
  const apiKeyHeader = req.headers['x-api-key'] || '';
  const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : apiKeyHeader;

  if (token !== MCP_AUTH_TOKEN) {
    return res.status(401).json({ error: 'Unauthorized: Invalid MCP token' });
  }
  next();
}

// 헬스 체크
app.get('/', (_req, res) => {
  res.json({ status: 'ok', service: 'global-ai-call-mcp', transport: 'streamable-http' });
});

// Streamable HTTP MCP 엔드포인트
app.post('/mcp', authMiddleware, async (req, res) => {
  const server = createMcpServer();
  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: undefined, // Stateless 모드
  });

  res.on('close', () => {
    transport.close();
    server.close();
  });

  try {
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  } catch (err) {
    console.error('[MCP ERROR]', err);
    if (!res.headersSent) {
      res.status(500).json({ error: 'Internal MCP server error' });
    }
  }
});

// GET/DELETE 요청에 대한 명시적 응답 (Stateless 서버 규격)
app.get('/mcp', (_req, res) => res.status(405).json({ error: 'Method Not Allowed (Stateless MCP)' }));
app.delete('/mcp', (_req, res) => res.status(405).json({ error: 'Method Not Allowed (Stateless MCP)' }));

app.listen(PORT, () => {
  console.log(`Global AI Call MCP Server running on :${PORT} -> ${BACKEND_API_URL}`);
});
