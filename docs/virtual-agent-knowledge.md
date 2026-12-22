# D-Contact — Virtual Agent & Knowledge Base

> ตัดสินใจเชิงสถาปัตยกรรมอยู่ที่ [ADR-013](adr/013-virtual-agent-knowledge.md)
>
> **อัปเดต (2026-12-18):** §4 เขียนใหม่ตามสัญญา `dc.participant.v1` ของ
> [ADR-042](adr/042-flow-runtime-and-automation-participants.md) ข้อ 10 (Flow รอบ 4, #1331)

## 1. โมดูลนี้แก้ปัญหาอะไร

งานที่เข้ามา 100 ชิ้น มีประมาณ 30–50 ชิ้นเป็นคำถามซ้ำที่มีคำตอบตายตัว
(สถานะออเดอร์ · เวลาทำการ · วิธีรีเซ็ตรหัส · ยอดค้างชำระ)
โมดูลนี้ทำให้ **งานเหล่านั้นไม่ต้องใช้คน** และเมื่อยังต้องใช้คน ก็ส่งต่อพร้อมบริบทครบ

ตัวชี้วัดเดียวที่ตัดสินว่าโมดูลนี้คุ้มหรือไม่: **containment rate** =
จำนวน session ที่จบโดยไม่มีการมอบหมายให้ agent ÷ session ทั้งหมด
(ต้องดูคู่กับ **CSAT ของ session ที่ถูก contain** เสมอ — ไม่งั้นเรากำลังวัดว่าเราไล่ลูกค้าเก่งแค่ไหน)

## 2. สถาปัตยกรรม

```mermaid
flowchart LR
  CH[apps/channels] --> R[apps/router]
  R -- flow node: Bot --> B[apps/bot · TS]
  B --> RET[retriever]
  RET <--> KB[("kb_articles + kb_chunks<br/>pgvector")]
  B --> LLM{{LLM provider<br/>cloud / on-prem}}
  B -- ANSWERED/HANDOFF/FAILED --> R
  B --> MSG[(messages ของ interaction เดิม)]
  B --> E[(dc.bot.events)]
  E --> API[apps/api]
  E -- kb.gap --> GAP[คิวงานทีมความรู้]
  KB --> AA[agent assist · ADR-014]
  KB --> PORTAL[หน้า self-service ลูกค้า]
```

**`apps/bot` ไม่มี state ของตัวเอง** — บทสนทนาอยู่ใน `messages` ของ interaction
ทำให้บอตล้มแล้ว restart ได้โดยไม่สูญบริบท และ QM ตรวจช่วงที่บอตคุยได้ทันที

## 3. โหมดการทำงานของบอต 3 ระดับ

| ระดับ | ทำอะไร | ต้องมีอะไร | ความเสี่ยง |
|---|---|---|---|
| **L1 — Menu/FAQ** | quick reply + คำตอบตายตัว จับคู่ด้วย keyword/intent | ไม่ต้องมี LLM | ต่ำ — ทำก่อนเสมอ |
| **L2 — RAG answer** | ค้นคลังความรู้ → ให้ LLM เรียบเรียงคำตอบพร้อมอ้างอิง | KB + embedding + LLM | ตอบผิด → บังคับ grounded + confidence |
| **L3 — Task bot** | ทำงานจริง (ค้นออเดอร์, นัดหมาย, เปลี่ยนที่อยู่) ผ่าน node `API call` | integration ([ADR-015](adr/015-integration-platform.md)) | ทำผิดกับข้อมูลจริง → ต้องยืนยันก่อนทุกครั้ง |

**ลำดับการทำ: L1 → L2 → L3** — L1 ให้ผลลัพธ์ 60% ของมูลค่าด้วย 10% ของความเสี่ยง

## 4. สัญญาของกล่อง `BOT` (`dc.participant.v1`)

บอตของเราเอง บอตของลูกค้า และ AI agent ของเจ้าอื่น เสียบเข้าผังผ่านกล่องเดียวกันและสัญญาเดียวกัน
โค้ดอยู่ที่ `packages/flow-engine/src/participant*.ts`

ค่าตั้งของกล่อง:

```jsonc
{
  "type": "BOT",
  "config": {
    "participantId": "…", // ผู้ร่วมสนทนาที่ลงทะเบียน
    "inputs": [{ "name": "topic", "var": "topic" }], // ส่งเฉพาะที่ระบุ ตัวแปร sensitive ต้องมี "allowSensitive": true
    "outputs": [{ "name": "intent", "var": "intent" }], // รับกลับเฉพาะที่ประกาศและชนิดตรง
    "turnTimeoutSec": 20, // เวลาที่บอตมีต่อหนึ่งรอบ
    "idleTimeoutSec": 300, // เวลาที่ลูกค้ามีในการตอบบอต
    "sessionTimeoutSec": 1800, // เวลารวมนับจากเริ่ม
    "maxTurns": 20,
  },
}
```

ทางออก: `resolved`, `handoff`, `failed`, `timeout` ผังเป็นเจ้าของเส้นทางเสมอ บอตเลือกคิวเองไม่ได้

ตัวรันผังส่งหนึ่งคำขอต่อรอบ:

```jsonc
{
  "protocol": "dc.participant.v1",
  "sessionId": "…",
  "interactionId": "…",
  "channel": "WEBCHAT",
  "turn": 2, // start = 1 แล้วเพิ่มทีละหนึ่ง; (sessionId, turn) คือคีย์ทำซ้ำ
  "event": "message", // start | message | end
  "language": "th",
  "inputs": { "topic": "billing" }, // start เท่านั้น
  "message": { "type": "text", "text": "…" }, // message เท่านั้น
  "reason": "TIMEOUT", // end เท่านั้น: TIMEOUT | MAX_TURNS | CUSTOMER_LEFT | FLOW_STOPPED
  "deadlineMs": 20000,
}
```

บอตตอบ:

```jsonc
{
  "sessionId": "…",
  "turn": 2,
  "status": "continue", // continue | resolved | handoff | failed
  "messages": [
    { "type": "text", "text": "…" },
    { "type": "quickReplies", "text": "…", "options": ["…"] },
  ],
  "outputs": { "intent": "billing" },
  "handoff": { "reason": "customer_request", "summary": "…" }, // summary แสดงให้ Agent ตอนรับงาน
  "sources": [{ "articleId": "kb_812", "title": "…" }],
  "confidence": 0.82,
}
```

กติกา:

- `continue` ต้องมีข้อความถึงลูกค้าอย่างน้อยหนึ่งข้อความ ไม่เกิน 5 ข้อความต่อรอบ ข้อความละไม่เกิน 2,000 ตัวอักษร
  ข้อความที่ยาวกว่านั้นทำให้คำตอบทั้งรอบถูกปฏิเสธ ไม่ตัดให้ เพราะข้อความที่ถูกตัดกลางประโยคอาจสื่อความผิด
- `quickReplies` ต้องมี `text` เพราะ LINE และ widget ไม่ส่งปุ่มที่ไม่มีคำถาม
- ข้อความและค่าใน `outputs` ห้ามมีอักขระควบคุม (ยกเว้น tab และขึ้นบรรทัด)
- ผังอ่าน `outputs` จากคำตอบที่จบ session เท่านั้น (`resolved` หรือ `handoff`) ส่วน `outputs` ในคำตอบ `continue`
  ไม่ถูกเก็บ บอตที่ได้ค่าระหว่างคุยต้องจำไว้เองแล้วส่งทั้งหมดในคำตอบสุดท้าย ตัวแปรที่ไม่มีในคำตอบนั้นคงค่าเดิม
- คำตอบที่ผิดรูป หรือ `sessionId`/`turn` ไม่ตรง ถือว่าบอตล้ม และผังออกทาง `failed`
- บอตไม่ตอบใน `turnTimeoutSec` ลูกค้าไม่ตอบใน `idleTimeoutSec` หรือครบเวลารวม ผังส่ง `end` แล้วออกทาง `timeout`
  บอตภายนอกที่ไม่ตอบจนหมดเวลาของปลายทาง (`timeoutMs` ซึ่งสั้นกว่า `turnTimeoutSec` ได้) ก็ออกทาง `timeout` เช่นกัน
  ส่วนบอตที่ตอบสถานะผิดพลาด เชื่อมต่อไม่ได้ หรือตอบผิดสัญญา ออกทาง `failed`
- ลูกค้าที่ Contact Governance จำกัด (ถอนความยินยอม คัดค้าน ข้อจำกัดตามกฎหมาย หรือต้องดูแลเป็นพิเศษ) ไม่ถูกส่งให้บอตเลย
  ผังออกทาง `failed` ทันทีโดยไม่เริ่ม session ถ้าถูกจำกัดระหว่างคุย บอตจะไม่ได้ข้อความถัดไป
  กล่อง API ก็ไม่ส่งข้อมูลของลูกค้ากลุ่มนี้ออกไปเช่นกัน และออกทาง `failed`
  ตรวจได้เฉพาะลูกค้าที่ผูก contact แล้ว (ส่วนใหญ่คือ LINE ที่เคยผูกไว้) รายละเอียดใน ADR-042 ข้อ 10
  ครบ `maxTurns` ก็ออกทาง `timeout` เช่นกัน
- ข้อความที่ลูกค้าพิมพ์ระหว่างรอบอตตอบ ถูกรวมส่งในรอบถัดไป คั่นด้วยขึ้นบรรทัด
  (เก็บไว้ไม่เกิน 5 ข้อความ ข้อความละไม่เกิน 2,000 ตัวอักษร)
- ข้อความของบอตบันทึกลงงานเดียวกันด้วยผู้ส่งชนิด `BOT`
- ทุกคำขอที่ออกนอกระบบมี header `X-DContact-Signature: t=<วินาที unix>,v1=<hex>` โดย `v1` คือ
  HMAC-SHA256 ด้วย secret ของปลายทาง บนข้อความ `<t>.<METHOD>.<path และ query>.<body>`
  ผู้รับควรตรวจทั้งลายเซ็นและเวลาไม่ห่างเกิน 5 นาที และใช้ header `Idempotency-Key` ทิ้งคำขอซ้ำ
- ถ้าไม่มี secret หรือเปิด secret ไม่ได้ ระบบไม่ส่งคำขอ และผังออกทาง `failed`
- บอตที่ต้องใช้เวลานาน ตอบคำขอด้วย HTTP `202` แล้วส่งคำตอบภายหลังด้วย `POST` ไปที่ `replyUrl` ในคำขอ
  (`/api/v1/flow-callbacks/{tenantId}/{connectionId}`) แบบ `Content-Type: application/json`
  ลงลายเซ็นแบบเดียวกันด้วย secret ของปลายทาง: `<t>.POST.<path ของ replyUrl>.<body>`
  (path เท่านั้น ไม่รวม `https://host`) และ body เป็นคำตอบตามสัญญาด้านบน
  - ส่งคำตอบได้ทันทีหลังรับคำขอ ไม่ต้องรอให้ `202` ถึงระบบก่อน
  - `200 ACCEPTED`: รับแล้ว; `200 ALREADY_ANSWERED`: เคยรับคำตอบนี้แล้ว ไม่ต้องส่งซ้ำ
  - `401 UNAUTHORIZED`: ลายเซ็นผิด เวลาห่างเกิน 5 นาที หรือปลายทางไม่มีหรือปิดอยู่ (ไม่บอกว่าข้อใด)
  - `409 NOT_WAITING`: ผังไม่รอคำตอบนี้แล้ว (หมด `turnTimeoutSec`, ลูกค้าออก หรือบอตถูกปิด) ไม่ต้องส่งซ้ำ
  - `422 INVALID_REPLY`: คำตอบผิดสัญญา ผังออกทาง `failed`
  - `413`, `415`: body เกิน 64 KB หรือไม่ใช่ JSON; `429 RATE_LIMITED`: ส่งถี่เกิน รอตาม `retryAfterSeconds`
- คำขอไม่มี `replyUrl` เมื่อระบบไม่ได้ตั้ง `FLOW_CALLBACK_BASE_URL`; ตอนนั้น `202` ถือว่าบอตไม่พร้อม
- ก่อนส่งออก ระบบปิดบังเบอร์โทร อีเมล เลขบัตรประชาชน และเลขบัตรเครดิต ตามที่ตั้งไว้ต่อผู้ร่วมสนทนา
  (รวมเลขไทยและเลขที่คั่นด้วยจุด ขีด หรือเว้นวรรค) ส่วน body ของกล่อง API ไม่ถูกปิดบัง
  เพราะ Admin เลือกตัวแปรที่ส่งเองทีละตัว และตัวแปร sensitive ต้องเปิด `allowSensitive`
- ผู้ร่วมสนทนาทุกชนิดต้องผ่าน contract test กลาง `checkParticipantContract`
  (รับคำขอ start/message/end และตอบรอบเดิมซ้ำด้วยคำตอบเดิม) ตัวจำลอง `SIMULATOR` ผ่านชุดนี้ใน unit test

ข้อกำหนดเดิมของ ADR-013 ยังใช้กับบอตของเราเอง (`BUILT_IN`): ไม่มี `sources` ห้ามส่งข้อความออก
และต้นทุนต่อรอบถูกส่งเข้า `dc.bot.events`

## 5. Data model

```prisma
model bot_agent    { id String @id  tenantId String  name String  level String // L1|L2|L3
                     channels String[]  locales String[]  version Int
                     status String      // DRAFT|PUBLISHED|ARCHIVED
                     persona Json       // น้ำเสียง, ข้อห้าม, ความยาวคำตอบ
                     guardrails Json    // หัวข้อต้องห้าม, ข้อมูลที่ห้ามถาม, คำที่ห้ามพูด
                     kbCollectionIds String[]  publishedAt DateTime? }
model bot_intent   { id String @id  botId String  name String  samples String[]
                     action Json }     // ตอบตรง / เรียก flow ย่อย / เก็บข้อมูล
model bot_session  { id String @id  botId String  interactionId String  turns Int
                     outcome String    // CONTAINED|HANDOFF|ABANDONED|FAILED
                     confidenceAvg Float  costTokens Int  startedAt DateTime  endedAt DateTime? }
model bot_test_case{ id String @id  botId String  question String  expect String
                     expectSourceId String?  lastResult String? }

model kb_collection{ id String @id  tenantId String  name String  visibility String } // INTERNAL|PUBLIC
model kb_article   { id String @id  collectionId String  title String  body String
                     locale String  tags String[]
                     ownerId String                    // บังคับมี
                     reviewDueAt DateTime              // บังคับมี — เลยกำหนดแล้วเตือน + ลดน้ำหนักใน retriever
                     status String  version Int  publishedAt DateTime? }
model kb_chunk     { id String @id  articleId String  ord Int  text String
                     embedding Unsupported("vector")   // pgvector
                     tokens Int }
model kb_gap       { id String @id  tenantId String  question String  hits Int
                     firstSeenAt DateTime  status String  assignedTo String? }  // OPEN|WRITING|DONE
```

**pgvector อยู่ใน Postgres เดิม ไม่เพิ่ม vector DB ตัวใหม่** — ปริมาณบทความระดับหลักพัน–หมื่น
ต่อ tenant ไม่ต้องการโครงสร้างพื้นฐานเพิ่ม และทำให้ RLS ต่อ tenant
([multi-tenancy §7](multi-tenancy.md)) ยังคุ้มครอง embedding ด้วยโดยอัตโนมัติ

## 6. คลังความรู้ — วงจรที่ทำให้มันไม่เน่า

```
kb.gap (คำถามที่บอตตอบไม่ได้ ≥ 3 ครั้ง)
  → คิวงานทีมความรู้ → เขียนบทความ → review → publish (มี owner + reviewDueAt)
  → re-embed อัตโนมัติ → ชุดทดสอบของบอตได้เคสใหม่ 1 ข้อ
  → บทความเลย reviewDueAt → เตือนเจ้าของ 14 วันก่อน → เลยกำหนด 30 วัน = ลดน้ำหนักใน retriever
```

ทุกบทความมีตัวเลข **ถูกใช้ตอบกี่ครั้ง / นำไปสู่ handoff กี่ครั้ง / ถูกกด "ไม่ช่วย" กี่ครั้ง** —
บทความที่ถูกใช้บ่อยแล้ว handoff บ่อยคือบทความที่เขียนผิดหรือคำถามซ้อนกันอยู่

## 7. Voice bot (เฟสหลัง)

ใช้ node `Bot` ตัวเดิม แต่ห่อด้วย ASR streaming + TTS ที่ `apps/telephony`
ข้อจำกัดภาษาไทยเหมือนที่ระบุไว้ใน [quality-management §5](quality-management.md) —
**barge-in และ latency < 1.2 วินาที เป็นเงื่อนไขว่าจะทำหรือไม่ทำ** ไม่ใช่เรื่องปรับทีหลัง

## 8. UI (`mockups/ai.html`)

| view | หน้าที่ |
|---|---|
| `bots` | **list** บอต + ระดับ + ช่องทาง + containment + สถานะ |
| `bot-form` | **new/edit**: persona, guardrails, KB ที่ใช้, เกณฑ์ confidence, ช่องทาง, ทดลองคุย |
| `bot-tests` | ชุดทดสอบ + ผลล่าสุด + ปุ่ม publish (กดไม่ได้ถ้าเทสต์ไม่ผ่าน) |
| `kb` | **list** บทความ + เจ้าของ + วันครบกำหนดทบทวน + สถิติการใช้ |
| `kb-form` | **new/edit**: เนื้อหา, แท็ก, ภาษา, เจ้าของ, รอบทบทวน, preview การค้นเจอ |
| `kb-gaps` | คำถามที่ยังไม่มีคำตอบ + จำนวนครั้ง + มอบหมายให้เขียน |
| `deflection` | containment rate, ต้นทุนต่อ session, สายที่บอตส่งต่อเพราะอะไร |

## 9. แผนเฟส

| เฟส | ได้อะไร |
|---|---|
| **B1** | KB CRUD + owner/review + ค้นหาข้อความธรรมดา + ใช้ใน agent assist ก่อน |
| **B2** | บอต L1 (menu/FAQ/intent) ในช่องทาง digital + handoff พร้อมบริบท |
| **B3** | บอต L2 (RAG + pgvector + grounded answer + sources) + kb_gap |
| **B4** | ชุดทดสอบ + versioning/publish gate + จอ deflection + ต้นทุนต่อ session |
| **B5** | บอต L3 (task bot ผ่าน integration) และ voice bot ถ้า latency/ภาษาผ่านเกณฑ์ |

## 10. ความเสี่ยง

| ความเสี่ยง | ทางรับมือ |
|---|---|
| บอตตอบผิดแบบมั่นใจ | grounded only + ต้องมี sources + เกณฑ์ confidence + ชุดทดสอบก่อน publish |
| ลูกค้าติดอยู่กับบอตออกไม่ได้ | `maxTurns` + คำว่า "คุยกับคน" ต้อง handoff ได้ทุกจังหวะ ไม่มีข้อยกเว้น |
| KB เน่า | owner + reviewDueAt บังคับ + ลดน้ำหนักบทความหมดอายุอัตโนมัติ |
| ต้นทุน token บานปลาย | quota `botSessionsPerMonth` + เก็บ cost ทุก session + L1 ก่อน L2 เสมอ |
| containment สูงแต่ลูกค้าไม่พอใจ | แสดง containment คู่ CSAT ของ session ที่ contain เสมอ |
| ข้อมูลลูกค้าไหลออกไป LLM ภายนอก | ชั้น redaction ก่อนส่ง prompt + on-prem สลับ provider ได้ ([ADR-006](adr/006-multi-vendor-telephony-gateway.md)) |

## รายงานที่โมดูลนี้เป็นเจ้าของ

`bot.containment` · `bot.handoff.reason` · `bot.fallback` · `bot.cost.session` · `bot.test.results` · `kb.gaps` · `kb.usage` · `kb.staleness` · `kb.retrieval`

รายละเอียดของแต่ละใบ (dataset · grain · มิติบังคับ · entitlement · ชั้น · drill-down · เฟส) อยู่ที่
[reporting-data-platform §7.5](reporting-data-platform.md) ซึ่งเป็น**แหล่งความจริงเดียว** —
ใบใหม่ต้องไปลงทะเบียนที่นั่นก่อน ห้ามตั้งใบรายงานขึ้นเองในโมดูล

`bot.test.results` เป็นใบชั้นกำกับเพราะเป็นหลักฐานของ publish gate — ห้ามลบทิ้งพร้อมเวอร์ชันเก่า

## เอกสารเกี่ยวข้อง

[ADR-013](adr/013-virtual-agent-knowledge.md) · [flow-engine.md](flow-engine.md) ·
[agent-assist.md](agent-assist.md) · [integration-platform.md](integration-platform.md)
