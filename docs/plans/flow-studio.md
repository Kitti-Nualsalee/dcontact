# Flow — แบบและแผนงาน (เทียบกับ Zoom Contact Center)

> สถานะ: **ร่างรอ owner ตัดสิน** · 13 ธันวาคม 2569
> ต่อยอดจาก [ADR-007](../adr/007-flow-engine.md), [ADR-021](../adr/021-flow-expression-node.md),
> [ADR-013](../adr/013-virtual-agent-knowledge.md) และ [flow-engine.md](../flow-engine.md)
> เอกสารนี้ไม่แทนเอกสารเดิม — ระบุเฉพาะสิ่งที่ **เปลี่ยน / เพิ่ม / เรียงลำดับใหม่** หลังเทียบกับ Zoom
> และหลังดูโค้ดที่มีอยู่จริง ณ main `ad40a72d`

## 1. สรุปสำหรับตัดสินใจ

1. แบบเดิม (ADR-007) **ใช้ต่อได้เกือบทั้งหมด** โครงหลักตรงกับ Zoom: ผังต่อช่องทาง, เวอร์ชัน + publish,
   ผังย่อย, กล่องที่มีทางออกตั้งชื่อ, ตัวแปร, เรียก HTTP, บอตเป็นกล่องหนึ่งในผัง
2. ช่องว่างสำคัญที่สุดเมื่อเทียบกับ Zoom และกับความต้องการ "รองรับ AI agent / bot / virtual agent" คือ
   **ยังไม่มีสัญญากลางสำหรับ "ผู้ร่วมสนทนาอัตโนมัติ"** — กล่อง `bot` เดิมผูกกับ `apps/bot` ของเราเองเท่านั้น
   เอกสารนี้เสนอ **Automation Participant Protocol** (§4) ให้บอตของเรา บอตภายนอก และ voice bot
   เสียบเข้ากล่องเดียวกันด้วยสัญญาเดียว (แนวเดียวกับ ASR provider protocol ของ QM)
3. ช่องว่างที่สอง: Zoom ให้ผัง **เดินต่อหลังส่งเข้าคิว** (ทางออก Overflow / Routing failed / Call finished)
   แบบเดิมของเราจบผังที่กล่องคิว จึงทำ overflow, แบบสำรวจหลังสาย และ "บอตรับไม่ไหวแล้วคิวเต็ม" ไม่ได้ในผัง (§5)
4. ลำดับงานที่เสนอ: **ตัวรันผัง (เสียง) → Designer ในแอป → ช่องทางข้อความ → Automation Participant
   (แชต) → voice bot → ความสามารถเสริม** รวม 6 รอบ (§8)
5. มีคำถามให้ owner ตัดสิน 5 ข้อ (§10) ทุกข้อมีตัวเลือกที่แนะนำ ซึ่งแผนนี้ใช้เป็นสมมติฐานไว้ก่อน

## 2. สิ่งที่เห็นจาก Zoom

ดูจาก Zoom Contact Center ของ OSD (อ่านอย่างเดียว ไม่ได้แก้อะไร) และเอกสารของ Zoom

### 2.1 โครงสร้าง

| เรื่อง | Zoom ทำอย่างไร |
|---|---|
| รายการผัง | แท็บ Flows / Subflows · คอลัมน์ ชื่อ, จำนวนเวอร์ชัน, สถานะ, แก้ล่าสุด, ช่องทาง, **Entry points** · มี Import |
| หนึ่งผัง = หนึ่งช่องทาง | Voice, Video, Chat (web), Facebook Messenger, LINE, Instagram, Email และ **Work Item** (งานที่ไม่ใช่บทสนทนา) |
| เวอร์ชัน | เลือกเวอร์ชันจาก dropdown บนหัว editor มีป้าย Published · ผังเสียงตัวอย่างมี 19 เวอร์ชัน |
| หน้า editor | ซ้าย: เมนูกล่อง (ลากวาง, แยก "พื้นฐาน" กับ "Advanced") · กลาง: canvas + minimap + undo/redo + zoom · ขวา: แผงตั้งค่า แท็บ **Settings / Exits** · บน: Connectors, Flow variables, Show data |
| เมนูกล่องเปลี่ยนตามช่องทาง | เสียงมี Bot ไม่มี Survey ในเมนู · Web chat มี Bot + Survey · Work Item ไม่มี Collect input/Bot |
| ทุกกล่องมีทางออกตั้งชื่อ | Send media: `Next step` / `Send media failed` · Set Skills: `Success` / `Fail` · Route to (คิว): `Call finished` / `Overflow` / `Routing failed` · Route to (Work Item): `Call finished` / `Call not answered` / `Call rejected` / `Call failed` |
| กล่อง Route to | ปลายทาง: คิว, ผังอื่น, inbox, agent, โทรออก, ตัดสาย · เลือกคิวแบบ **ระบุตรง** หรือ **จากตัวแปร** · แสดงสรุปคิวในแผง (จำนวน agent, วิธีแจกงาน, รอสูงสุด, overflow) |

### 2.2 กล่องทั้งหมดและกล่องของเราที่เทียบได้

| กล่องของ Zoom | หน้าที่ | ของเรา (flow-engine §2) | ข้อสรุป |
|---|---|---|---|
| Start | จุดเข้า ผูกกับเบอร์/ช่องทาง | `trigger` | ตรงกัน |
| Send media | ส่งเสียง/ข้อความ/รูป | `play` | ตรงกัน |
| Collect input | รับปุ่มกด เสียงพูด เมนู quick reply | `collect` | ตรงกัน |
| Route to | ส่งเข้าคิว/ผัง/agent/โทรออก/ตัดสาย | `queue`, `agent`, `transfer`, `end`, `subflow` | เราแยกกล่องตามปลายทาง — คงไว้ (validate ง่ายกว่า) |
| Condition | แตกกิ่งตามเวลา วัน เวลาทำการ ตัวแปร **ข้อมูลคิว** | `condition` | เพิ่มแหล่งข้อมูล "สถานะคิว" (จำนวนรอ, agent ว่าง, เวลารอโดยประมาณ) |
| Set variables | ตั้งตัวแปร global/custom | `setvar` | ตรงกัน |
| **Set Skills** | กำหนด skill ระหว่างผัง ทั้งแบบระบุและจากตัวแปร | เป็นฟิลด์ของกล่อง `queue` | **ไม่เพิ่มกล่อง** — ให้ `setvar` เขียนตัวแปรสงวน `routing.skills` / `routing.priority` แล้วกล่อง `queue` อ่าน (ตามหลักคุม palette §2 ของเอกสารเดิม) |
| HTTP call | GET/POST/PUT/DELETE ซ่อน credential | `api` ผ่าน `int_connections` | ตรงกัน |
| Connector | เรียก connector สำเร็จรูป | `api` | ใช้กล่องเดียวกัน |
| Script | JavaScript เต็มรูป รันฝั่ง cloud | `expression` (ADR-021) | **ไม่ตาม Zoom** — คงนิพจน์ sandbox ไม่มี I/O |
| DataTable | อ่านตารางข้อมูลของ tenant | ไม่มี | **เพิ่ม `lookup`** ในรอบหลัง (เช่น วันหยุด, เบอร์ VIP, map รหัสสาขา → คิว) |
| Bot | ส่งบทสนทนาให้บอต/virtual agent แล้วรับกลับ | `bot` | **ขยายเป็น Automation Participant** (§4) |
| Survey | ส่งแบบสำรวจท้ายผัง ทับค่าระดับคิว | `survey` | ตรงกัน — ต้องมี §5 ก่อนจึงทำได้ |
| Subflow | เรียกผังย่อย | `subflow` | ตรงกัน |
| Profile update and sync | หา contact ที่ตรงแล้วผูกกับบทสนทนา | ไม่มี | **เพิ่ม `identify`** ใช้ Cus360 identity ที่มีอยู่ (รอบหลัง) |

### 2.3 Virtual Agent และบอตภายนอกของ Zoom

- Zoom Virtual Agent แยกเป็นผลิตภัณฑ์ มีสองแบบ: **Receptionist** (ตั้งค่าไม่กี่คลิก ต่อสายหาคน/เบอร์ภายใน
  ตอบจากไฟล์หรือเว็บไซต์) และ **Advanced AI agent** (prompt กำหนดเอง, เชื่อมระบบภายนอก, โอนให้คนเมื่อช่วยไม่ได้)
  ทั้งสองแบบ **เสียบเข้าผังผ่านกล่อง Bot** — ผังยังเป็นเจ้าของเส้นทาง
- **แชตบอตภายนอก** ต่อผ่าน "action + trigger": Zoom POST ข้อความไปหาบอตแล้วรอคำตอบ (sync) หรือบอต push
  กลับทาง webhook (async) · ส่งตัวแปรของบทสนทนาให้ **เฉพาะข้อความแรก** · บอตตอบ `completed: true`
  เพื่อคืนการควบคุมให้กล่องถัดไป · มี `customData` ที่บอตต้องส่งคืนเหมือนเดิมเพื่อจับคู่บทสนทนา
- **voice bot ภายนอก** ต่อผ่าน SIP: กล่อง Bot โอนขาเสียงไปหาบอต · ข้อมูลเล็กไปกับ SIP header ·
  ข้อมูลใหญ่/อ่อนไหว (สรุป, transcript, metadata) บอตส่งกลับทาง webhook **ก่อน** คืนสายด้วย SIP REFER
- เอกสาร Zoom **ไม่ระบุ** ค่า timeout, การ retry และสิ่งที่เกิดเมื่อบอตเงียบหาย — เป็นจุดที่เราควรกำหนดให้ชัดกว่า

## 3. สิ่งที่มีอยู่จริงในโค้ดตอนนี้

| เรื่อง | สถานะ |
|---|---|
| ตัวรันผัง, ตาราง `flows` / `flow_versions`, Designer ในแอป | ยังไม่มี |
| เมนูเสียงแบบตายตัว | มี — `VoiceDestination.entryMode = DIRECT_QUEUE \| IVR` + `ivrConfig` (JSON) ใน `apps/router/src/inbound-voice-router.ts`: พูดเลือก → กดเลือก → คิวสำรองหลังผิดสองรอบ |
| คำสั่งเล่นเสียง/รับปุ่มไปยัง FreeSWITCH | มี (ใช้โดยเมนูข้างบน) |
| ส่งต่อเข้าคิวแบบ managed, บันทึกเสียง, นัดโทรกลับ, Outbound, สายเข้าทาง DID | มี ผ่านสายจริงบน Solo แล้ว |
| Webchat, LINE เข้าคิวถึง Agent | มี — แต่ **ผังยังส่งข้อความออกเองไม่ได้** (`dc.channel.commands` ยังไม่มีในโค้ด) |
| เวลาทำการ (`BusinessHours`) | มีตาราง |
| `apps/bot`, คลังความรู้ | ยังไม่มี (มีแต่ ADR-013) |
| ASR provider protocol + simulator | มี (QM) — ใช้เป็นต้นแบบของ §4 และใช้ซ้ำใน voice bot |
| Cus360 identity, Contact Governance, Case, Journey | มี — เป็นสิ่งที่กล่อง `identify` / `case` จะเรียก |

## 4. Automation Participant Protocol (ส่วนที่เพิ่มใหม่)

### 4.1 หลักการ

"AI agent", "bot", "virtual agent" และ IVR อัจฉริยะของเจ้าอื่น ต่างกันที่ข้างใน แต่ **เหมือนกันที่ขอบ**:
ผังยกบทสนทนาให้ชั่วคราว → ผู้ร่วมสนทนาคุยกับลูกค้าหลายรอบ → คืนผลลัพธ์พร้อมบริบท
จึงใช้ **กล่องเดียว** (`bot` เปลี่ยนชื่อที่แสดงเป็น "ผู้ช่วยอัตโนมัติ") กับ **สัญญาเดียว** และมีตัวแปลง (adapter) ตามชนิด

กติกาที่คงจาก ADR-013 และ ADR-007:

- **ผังเป็นเจ้าของเส้นทางเสมอ** ผู้ร่วมสนทนาเลือกคิว/โอนสายเองไม่ได้ ทำได้แค่ **คืนผลพร้อมข้อเสนอ**
  (เช่น `intent = billing`) แล้วผังตัดสิน — ต่างจาก voice bot ของ Zoom ที่ REFER ไปหาคิวได้เอง
- ข้อความที่ผู้ร่วมสนทนาคุยกับลูกค้า **เขียนลง `messages` ของ interaction เดียวกัน** Agent และ QM เห็นต่อเนื่อง
- ตัวรันผังถือ **นาฬิกาเอง**: หมดเวลารวม, หมดเวลาต่อรอบ, จำนวนรอบสูงสุด — ผู้ร่วมสนทนาเงียบหายก็ออกทาง `timeout`

### 4.2 กล่องในผัง

```jsonc
{ "id": "n_assistant", "type": "bot",
  "data": {
    "participantId": "…uuid…",          // ผู้ร่วมสนทนาที่ลงทะเบียนไว้ของ tenant (§4.4)
    "inputs":  { "customerName": "$.contact.name", "topic": "$.vars.topic" },   // ส่งเฉพาะที่ระบุ
    "outputs": { "intent": "intent", "verified": "isVerified" },                 // รับเฉพาะที่ระบุ
    "maxTurns": 12, "turnTimeoutSec": 20, "sessionTimeoutSec": 600 },
  "outputs": ["resolved", "handoff", "failed", "timeout"] }
```

| ทางออก | ความหมาย | ผังมักทำต่อ |
|---|---|---|
| `resolved` | จบเรื่องได้เอง | แบบสำรวจ / จบ |
| `handoff` | ต้องการคน พร้อม `reason`, สรุป, ตัวแปรที่เก็บได้ | เข้าคิว (สรุปแสดงให้ Agent ตอนรับงาน) |
| `failed` | ผู้ร่วมสนทนาตอบ error หรือผิดสัญญา | เข้าคิวสำรอง |
| `timeout` | เกินนาฬิกาของตัวรันผัง | เข้าคิวสำรอง |

### 4.3 สัญญา v1 (ข้อความ)

ตัวรันผัง → ผู้ร่วมสนทนา (HTTP POST, ลงลายมือชื่อ HMAC):

```jsonc
{ "protocol": "dc.participant.v1",
  "sessionId": "…", "interactionId": "…", "tenantId": "…", "channel": "WEBCHAT",
  "turn": 1, "event": "start",              // start | message | end
  "inputs": { "customerName": "…", "topic": "…" },     // เฉพาะ event=start
  "message": { "type": "text", "text": "…" },
  "language": "th", "deadlineMs": 20000 }
```

ผู้ร่วมสนทนา → ตัวรันผัง (ตอบ sync ภายใน `deadlineMs` **หรือ** ตอบ `202` แล้ว POST กลับทาง callback ของ session):

```jsonc
{ "sessionId": "…", "turn": 1,
  "messages": [ { "type": "text", "text": "…" }, { "type": "quickReplies", "options": ["…"] } ],
  "status": "continue",                     // continue | resolved | handoff | failed
  "outputs": { "intent": "billing", "verified": true },
  "handoff": { "reason": "customer_request", "summary": "…" },
  "sources": [ { "articleId": "…", "chunk": 3 } ], "confidence": 0.82 }
```

จุดที่กำหนดชัดกว่า Zoom:

| เรื่อง | กติกา |
|---|---|
| หมดเวลาต่อรอบ | ค่าเริ่มต้น 20 วินาที (แชต) / 6 วินาที (เสียง) เกินแล้ว retry 1 ครั้ง ถ้ายังไม่ตอบ → `timeout` |
| ทำซ้ำได้ (idempotent) | คีย์ `(sessionId, turn)` — ส่งซ้ำได้ผลเดิม ตอบซ้ำถูกทิ้ง |
| ข้อมูลที่ส่งออก | เฉพาะ `inputs` ที่ผังระบุ ตัวแปร `sensitive` ส่งได้เมื่อ participant ถูกทำเครื่องหมายว่ารับข้อมูลอ่อนไหวได้ |
| ข้อมูลที่รับกลับ | เฉพาะคีย์ใน `outputs` ของกล่อง ชนิดต้องตรงกับที่ประกาศ ที่เหลือทิ้ง |
| ความยินยอม | ก่อนเริ่ม session ตรวจ Contact Governance ตามจุดประสงค์ของ participant (เช่น ห้ามส่งให้ผู้ประมวลผลภายนอก) |
| โควตา | นับ session ต่อ tenant ต่อเดือน (ADR-013: `botSessionsPerMonth`) เกินแล้วออกทาง `failed` |
| บันทึก | ทุกรอบลง flow trace (เวลา, สถานะ, ขนาด) ไม่เก็บ payload ดิบของตัวแปร `sensitive` |

### 4.4 ชนิดของผู้ร่วมสนทนา (adapter)

| ชนิด | คืออะไร | ทางเชื่อม | รอบที่ทำ |
|---|---|---|---|
| `SIMULATOR` | ตัวจำลองตามสคริปต์ ใช้ทดสอบและ contract test | ใน process | รอบ 4 |
| `EXTERNAL_HTTP` | บอต/AI agent ของลูกค้าหรือเจ้าอื่น (Dialogflow, Botpress, agent ที่เขียนเอง) | สัญญา v1 ตรง ๆ หรือผ่านตัวแปลงใน `int_connections` | รอบ 4 |
| `BUILT_IN` | `apps/bot` ของเรา: ตอบจากคลังความรู้ + LLM provider (ADR-013) | สัญญา v1 ภายใน | แยกสายงาน (ต้องมีคลังความรู้ก่อน) |
| `VOICE_STREAM` | voice bot ที่รับเสียงสด | ตัวรันผังสั่ง telephony เปิดสตรีมเสียงสองทางไปหา participant; ข้อความควบคุมใช้สัญญา v1 เดิม | รอบ 5 |
| `VOICE_SIP` | voice bot ที่รับเป็นสาย SIP (แบบ Zoom) | โอนขาเสียงไปปลายทาง SIP ที่ลงทะเบียน ผลกลับทาง callback ก่อนคืนสาย | รอบ 5 (ถ้ามีลูกค้าต้องการ) |

Participant ลงทะเบียนเป็น tenant metadata (ชื่อ, ชนิด, ปลายทาง, secret ใน secret store, ช่องทางที่รองรับ,
รับข้อมูลอ่อนไหวได้หรือไม่) และมี **contract test กลาง** ชุดเดียวที่ทุกชนิดต้องผ่าน เหมือน ASR provider

### 4.5 "AI agent" ที่ลงมือทำงานแทนลูกค้า

AI agent ที่เรียกเครื่องมือได้ (เช็คยอด เลื่อนนัด เปิดเคส) ใช้สัญญาเดียวกัน โดย:

- เครื่องมือที่แตะข้อมูลของ D-Contact (เปิดเคส, จองโทรกลับ) เรียกผ่าน Public API เดิมด้วย service principal ของ
  participant — สิทธิ์และ audit อยู่ที่เดิม ไม่เปิดทางลัดในตัวรันผัง
- เครื่องมือของระบบลูกค้าเป็นเรื่องของ participant เอง
- ผลที่ผังต้องใช้ตัดสินใจกลับมาทาง `outputs` เท่านั้น

## 5. ผังเดินต่อหลังเข้าคิว (เปลี่ยนจากแบบเดิม)

แบบเดิม: กล่อง `queue` คือจุดจบของผัง (`HANDED_OFF`) · Zoom: Route to มีทางออก `Overflow` / `Routing failed` / `Call finished`

ข้อเสนอ: **คงเส้นแบ่งเดิม** (ACD เป็นเจ้าของการจับคู่) แต่ให้กล่อง `queue` มีทางออกที่ ACD เป็นผู้แจ้งผล

```
queue → ผังเข้าสถานะ SUSPENDED (ไม่เดิน ไม่ถือ timer ของตัวเอง)
      → ACD แจ้งผลครั้งเดียว:
          overflow      (รอเกิน / คิวเต็มตาม policy ของคิว)   → ผังเดินต่อ เช่น เสนอโทรกลับ, ฝากข้อความ, คิวอื่น
          routingFailed (ไม่มี agent ที่มี skill, คิวปิด)        → ผังเดินต่อ
          completed     (Agent ปิดงานแล้ว)                      → ผังเดินต่อ เช่น แบบสำรวจ
      → ไม่ต่อเส้น = พฤติกรรมเดิมของคิว
```

- นัดโทรกลับตอนคิวยาว (`managed-callback.ts`) และ overflow ที่ตอนนี้เป็นค่าของคิว ยังทำงานเหมือนเดิมเมื่อไม่ต่อเส้น
- ทำใน **รอบ 6** ไม่อยู่ในรอบแรก รอบแรกกล่องคิวยังเป็นจุดจบ แต่ **schema ของ state เผื่อ `SUSPENDED` ไว้ตั้งแต่ต้น**
  เพื่อไม่ต้อง migrate state กลางทาง

## 6. ส่วนเพิ่มอื่นจากการเทียบ

| เรื่อง | ข้อเสนอ |
|---|---|
| Entry point แยกจากผัง | ตาราง `flow_entry_points (tenantId, channel, entryRef, flowId)` — `entryRef` = เบอร์ปลายทางเสียง / widget / LINE channel · หน้ารายการผังแสดงคอลัมน์ Entry points แบบ Zoom · `VoiceDestination.entryMode` เพิ่มค่า `FLOW` |
| ขอบเขตตัวแปร | `system.*` (อ่านอย่างเดียว: ช่องทาง, เบอร์, เวลา, ภาษา) · `contact.*` (จาก Cus360 หลัง `identify`) · `vars.*` (ของผัง) · `routing.*` (สงวน: skills, priority) · ตัวแปรของ tenant ที่ใช้ร่วมหลายผังทำเป็น `lookup` ไม่ทำ global ที่เขียนได้ |
| ข้อมูลจากหน้าเว็บ | webchat widget ส่ง `pageData` (ที่ tenant ประกาศชื่อคีย์ไว้) เข้าเป็น `system.web.*` ตอนเริ่มผัง |
| เมนูกล่องตามช่องทาง | Designer แสดงเฉพาะกล่องที่ใช้ได้กับช่องทางของผัง (ใช้ capability matrix §3 เดิม) แทนการให้ลากได้แล้วค่อยฟ้องตอน publish |
| แผงตั้งค่าของกล่องคิว | แสดงสรุปคิวที่เลือก (จำนวน Agent, วิธีแจกงาน, รอสูงสุด) และเลือกคิว **จากตัวแปร** ได้ |
| Import / Export | export ผังเป็น JSON, import เป็น draft (map คิว/participant ใหม่ตอน import) — ใช้ย้ายผังระหว่าง dev → Solo → ลูกค้า |
| Work Item | ผังสำหรับงานที่ไม่ใช่บทสนทนา (เคส, งานนัดโทรกลับ) — **ยังไม่ทำ** บันทึกไว้เป็นช่องทางในอนาคต |
| Video | ไม่อยู่ในขอบเขต |
| Script เต็มรูป | ไม่ทำ (ADR-021) |

## 7. Flow Designer ในแอป

- อยู่ใน Console ภายใต้เมนูการตั้งค่า routing: หน้ารายการ (Flows / Subflows) และหน้า editor เต็มจอ
- ใช้ `@xyflow/react` เป็น dependency ปกติของ `apps/console` (ADR-007 ข้อ 8 พูดถึง CDN สำหรับ mockup เท่านั้น)
  และ component จาก `packages/ui-react` ตาม `docs/ui-principles.md`
- โครงหน้าตาม mockup เดิม + สิ่งที่เห็นจาก Zoom: ซ้ายเมนูกล่อง (พื้นฐาน / ขั้นสูง), กลาง canvas + minimap +
  undo/redo, ขวาแผง **ตั้งค่า / ทางออก**, บน: ตัวเลือกเวอร์ชัน + ป้ายสถานะ, ตัวแปรของผัง, ตรวจผัง, บันทึกร่าง, เผยแพร่
- ต้องใช้คีย์บอร์ดได้ครบ (เพิ่มกล่อง, ต่อเส้น, ย้าย focus) — เป็นงานที่ใช้ `ux-designer` ก่อนเขียน และ `ui-reviewer` ก่อนส่ง
- ตรวจผังก่อนเผยแพร่: ไม่มีทางสำรอง, กล่องที่ไม่มีเส้นออก, กล่องที่ใช้กับช่องทางนี้ไม่ได้, คิว/participant ที่ถูกปิด,
  ผังย่อยวน, ลูปที่ไม่มีการรอลูกค้า

## 8. แผนงาน

หนึ่งสายงาน `integration/flow` ทุกรอบอยู่หลัง flag ต่อ tenant และจบด้วยการทดลองบน Solo

| รอบ | ได้อะไร | งานหลัก | ต้องมีก่อน |
|---|---|---|---|
| **1 ตัวรันผัง (เสียง)** | สายเข้าเดินตามผังที่เก็บเป็นข้อมูล แทนเมนูตายตัว | ตาราง `flows`, `flow_versions`, `flow_entry_points` + RLS · interpreter ใน `apps/router` (state ใน Redis, รอ event, timer, ทำซ้ำไม่ได้) · กล่อง `trigger`, `condition` (เวลาทำการ/ตัวแปร), `play`, `collect`, `setvar`, `queue`, `end` · ทางออกตั้งชื่อ + ทางสำรอง + ทางออกสุดท้ายระดับตัวรัน · pin เวอร์ชันต่อสาย · flow trace แบบย่อ · แปลง `ivrConfig` เดิมเป็นผังอัตโนมัติ · API CRUD + publish + validate (ยังไม่มีหน้าจอ แก้ผ่าน API/seed) | — |
| **2 Designer** | Tenant Admin สร้าง/แก้/เผยแพร่ผังเองใน Console | หน้ารายการ + editor (§7) · เวอร์ชัน, ย้อนเวอร์ชัน · Import/Export · หน้าดูเส้นทางของสาย (trace) ในประวัติงาน | รอบ 1 |
| **3 ช่องทางข้อความ** | Webchat และ LINE เดินตามผัง | `dc.channel.commands` + ฝั่งส่งออกของ webchat/LINE · `play`/`collect` แบบข้อความและ quick reply · หมดเวลาเมื่อลูกค้าเงียบ · `pageData` จาก widget | รอบ 1 (ทำคู่กับรอบ 2 ได้) |
| **4 Automation Participant (แชต)** | เสียบบอต/AI agent ภายนอกเข้าผังแชตได้ | สัญญา v1 (§4) + contract test + `SIMULATOR` + `EXTERNAL_HTTP` · ลงทะเบียน participant ใน Console · สรุปจาก participant แสดงให้ Agent ตอนรับงาน · ตรวจความยินยอม + โควตา · กล่อง `api` | รอบ 3 |
| **5 Voice bot** | ผู้ร่วมสนทนาอัตโนมัติบนสายเสียง | สตรีมเสียงสองทางจาก FreeSWITCH (`VOICE_STREAM`) · ตัดเสียงแทรก (barge-in), เงียบเกิน, คืนสายให้ผัง · ตัวจำลอง voice bot · `VOICE_SIP` เมื่อมีลูกค้าต้องการ | รอบ 4 + ผลวัดโหลดบน Solo |
| **6 ความสามารถเสริม** | ผังเดินต่อหลังคิว, ผังย่อย, แบบสำรวจ, ตารางข้อมูล | `SUSPENDED` + ทางออกของคิว (§5) · `subflow` · `lookup` · `identify` · `expression` (เงื่อนไข ADR-021: มีเคสจริง 3 เคส) · จำลองการเดินผัง · `case`, `callback`, `voicemail`, `transfer` | รอบ 1–2; แต่ละกล่องขึ้นกับโมดูลของมัน |

`apps/bot` + คลังความรู้ (ADR-013) เป็น **สายงานแยก** เริ่มได้หลังรอบ 4 เพราะเสียบเข้าด้วยสัญญาเดียวกัน

### เกณฑ์รับงานรอบ 1

- สายเข้าที่เบอร์ปลายทางซึ่งผูกผัง เดินครบ: เวลาทำการ → ทักทาย → กดเลือก → เข้าคิวที่ถูกต้อง → Agent รับสาย
- กดผิด/ไม่กด เดินตามเส้นที่ผังกำหนด · กล่องพังไปทางสำรอง · ทางสำรองพังเข้าคิวเริ่มต้นของ tenant — **ไม่มีกรณีวางสายเงียบ**
- เผยแพร่เวอร์ชันใหม่ระหว่างมีสายค้าง: สายค้างใช้เวอร์ชันเดิม สายใหม่ใช้เวอร์ชันใหม่
- router restart ระหว่างรอปุ่มกด: สายเดินต่อได้ (ต่อยอด restore ของ #1043)
- event ซ้ำจาก Kafka ไม่ทำให้ผังเดินซ้ำ
- tenant หนึ่งอ่าน/รันผังของอีก tenant ไม่ได้ (ทดสอบ RLS)
- เบอร์ปลายทางที่ยังเป็น `DIRECT_QUEUE` / `IVR` ทำงานเหมือนเดิมทุกประการเมื่อปิด flag
- ทดลองสายจริงบน Solo ผ่านเบอร์ทดสอบ

### ความเสี่ยงหลัก

| ความเสี่ยง | การรับมือ |
|---|---|
| router กลายเป็นตัวเก็บสถานะของทุกสาย | แยก module `flow/` ขอบเขตชัด, Redis namespace แยก, flag ต่อ tenant, ทดสอบ restart/ซ้ำ ตั้งแต่รอบ 1 |
| migration บนฐานร่วม | พัฒนาบนฐานแยก `dcontact_flow`; ขึ้น Solo รอ owner ตามกติกา |
| ผังที่ลูกค้าสร้างทำให้สายค้าง | เพดานจำนวนกล่องที่เดินต่อสาย, เพดานอายุผัง, ตรวจลูปตอนเผยแพร่ |
| บอตภายนอกช้า/ล่ม ทำให้ลูกค้ารอ | นาฬิกาอยู่ที่ตัวรันผัง, ทางออก `timeout` บังคับต่อเส้นตอนเผยแพร่ |
| ข้อมูลส่วนบุคคลรั่วไปหาบอตภายนอก | ส่งเฉพาะ `inputs` ที่ระบุ, ธง sensitive, ตรวจ Contact Governance ก่อนเริ่ม session |
| voice bot ต้องการ latency ต่ำ | วัดบน Solo ก่อนตัดสินรูปแบบสตรีม (รอบ 5 มีขั้นวัดก่อนเขียนจริง) |

## 9. เอกสารที่ต้องแก้เมื่อ owner ยืนยัน

- ADR ใหม่ (เลขถัดไป 042): Automation Participant Protocol + ผังเดินต่อหลังคิว — แก้ ADR-007 ข้อ 7 และ ADR-013 ข้อ 1
- `docs/flow-engine.md`: ทางออกของ `queue`, ขอบเขตตัวแปร, `flow_entry_points`, กล่อง `lookup` / `identify`, แผนรอบแทน FL1–FL6
- `docs/dphone-device-protocol.md` ไม่กระทบ

## 10. คำถามถึง owner

1. **ขอบเขตรอบ 1** — ก. ตัวรันผังเสียงอย่างเดียว แก้ผังผ่าน API/seed, Designer เป็นรอบ 2 **(แนะนำ)** ·
   ข. รอบ 1 รวม Designer (ช้ากว่าราวเท่าตัวก่อนได้ทดลองสายจริง)
2. **บอต/AI agent** — ก. ทำสัญญากลาง + ตัวจำลอง + ต่อบอตภายนอกก่อน, `apps/bot` ของเราเป็นสายงานแยกภายหลัง **(แนะนำ)** ·
   ข. ทำ `apps/bot` + คลังความรู้ของเราเองก่อน
3. **ผังเดินต่อหลังเข้าคิว** (§5) — ก. รับแนวนี้ ทำในรอบ 6 และเผื่อ state ไว้ตั้งแต่รอบ 1 **(แนะนำ)** ·
   ข. คงแบบเดิม ผังจบที่คิว overflow/แบบสำรวจเป็นค่าของคิวเท่านั้น
4. **Script เต็มรูปแบบ Zoom** — ก. ไม่ทำ คง `expression` ตาม ADR-021 **(แนะนำ)** · ข. เปิด JavaScript เต็มรูป
5. **"visual agent" ในคำสั่ง** — ผมตีความว่าเป็น **Virtual Agent** แบบของ Zoom (§2.3, §4) ·
   ก. ถูกต้อง **(สมมติฐานที่ใช้)** · ข. หมายถึงอย่างอื่น เช่น agent แบบวิดีโอ/avatar — ถ้าใช่จะเป็นชนิด participant ใหม่และต้องมีช่องทางวิดีโอก่อน

## แหล่งอ้างอิง

- Zoom Contact Center ของ OSD — หน้า Flows, flow editor (Voice, Web Chat, Work Item) และ Virtual Agents (ดู 13 ธ.ค. 2569)
- [Zoom — Flows](https://library.zoom.com/business-services/zoom-contact-center/zoom-customer-experience/zoom-contact-center-components/flows)
- [Zoom — Embed the Voice Bot Widget in a Call Flow](https://developers.zoom.us/docs/contact-center/library/guides/3p-voicebot/zcc-config)
- [Zoom — Define Data Mapping and Webhook Payloads](https://developers.zoom.us/docs/contact-center/library/guides/3p-voicebot/data-mapping/)
- [Zoom — Integrate third-party chatbots with actions and triggers](https://developers.zoom.us/docs/contact-center/library/guides/chatbot/)
