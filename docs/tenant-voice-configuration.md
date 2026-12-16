# การตั้ง skills และ binding ของ Voice V1

ขอบเขตตาม #711 และ Phase Contract #704: Admin เปลี่ยน required skills ของคิว,
skills/ระดับของ Agent และ DIRECT_QUEUE binding ที่ operator reserve ไว้ได้
Supervisor อ่าน projection เฉพาะทีมปัจจุบันของตน ไม่มี email หรือ invitation details

## ใช้งานผ่าน Console

- เปิดตั้งค่า Voice → คิว → รายละเอียด เพื่อแทนชุด required skills และดู eligibility
- เปิดตั้งค่า Voice → ทักษะ Agent เพื่ออ่าน roster และแทนชุด skills ของ AGENT
  บัญชี PENDING_ACTIVATION เตรียม skills ได้ แต่ยังไม่รับงานแทนผู้ใช้
- เปิดตั้งค่า Voice → ปลายทาง เพื่อเลือกคิวและบันทึก inactive binding
- ใส่เหตุผลก่อนบันทึก ผลสำเร็จต้องอ่านกลับจาก server ถ้า response หายให้ตรวจคำสั่งเดิม
  ถ้า revision เปลี่ยนให้โหลดข้อมูลใหม่ก่อนแก้

การเปิด managed routing ต้องมี direct runtime version 1 ที่ heartbeat ยังไม่หมดอายุ
และ required skill อย่างน้อยหนึ่งรายการ Binding ต้องอ้างคิวที่เปิดแล้วและ node ที่ reserve ไว้
หาก runtime ไม่พร้อมยังบันทึก inactive configuration หรือปิดใช้งานได้
คำเตือนไม่มี Agent ที่ eligible และ AVAILABLE ไม่เปลี่ยน presence
และไม่ทำให้ configuration ที่ถูกต้องกลายเป็น invalid

## Operator และ migration

`TenantVoiceProvisioningPolicy.destinationPool` เป็น operator authority:
แต่ละรายการอ้าง `destinationId` ของ VoiceDestination ที่ reserve ใน tenant เดียวกัน
และ `telephonyNodeId` ของ direct runtime ที่รับผิดชอบปลายทางนั้น
operator เตรียมแถวด้วย `voiceConfigVersion=1`, `configRevision=1`, `isActive=false`
และ queue/team ที่มีอยู่แล้ว Browser สร้าง destination หรือแก้ pool ไม่ได้

migration เพิ่ม tenant-bound composite foreign keys และ FORCE RLS ให้
`agent_skills`/`queue_skills` พร้อม level checks 1–5 หากพบ assignment ข้าม tenant
จะหยุดและ rollback แทนการแก้ข้อมูลอัตโนมัติ ต้องตรวจข้อมูลเดิมก่อน deploy

## สัญญาคำสั่ง

PUT required-skills, Agent skills และ binding ใช้ `commandId`, `expectedRevision`,
`reasonCode`, `reason` พร้อมชุดข้อมูลใหม่ Server ตรวจสิทธิ์จาก domain user ปัจจุบัน
แล้วถือ command/config/reference fences และ NOWAIT locks ตรวจงานค้างรวม legacy
ก่อน commit resource/revision/audit/receipt ใน transaction เดียว

PATCH คิว (`/api/v1/tenant-voice/queues/:id`) รับ `name`, `isActive` และ `recordingEnabled` (boolean, #991)
อย่างน้อยหนึ่งฟิลด์ `recordingEnabled` ผ่าน command/revision/receipt/audit เดียวกัน (`changedKeys` มี `recordingEnabled`)
และ GET คิวทั้ง catalog และ detail คืน `recordingEnabled` DB guard ยอมให้แก้คอลัมน์ `recording_enabled` ในคำสั่ง `QUEUE_UPDATE`
คิว managed เปิดใช้ได้เมื่อ auto QM ปิดและโหมดถอดความไม่ใช่ `MANUAL` (ดู AM2.4 ด้านล่าง) ไม่เช่นนั้นได้ `RESOURCE_POLICY_NOT_READY` (503)

PUT ทักษะของ Agent แทนเฉพาะทักษะ v1 (#977) ทักษะ legacy ของ Agent (เช่นจาก seed) คงอยู่และใช้กับคิว legacy ต่อ
GET ยังคืนทักษะ legacy ใน `items` ด้วย client ต้องส่งเฉพาะทักษะ v1 ของทีม ถ้าส่งทักษะ legacy กลับไปจะได้ `REFERENCE_SCOPE_MISMATCH`

`CONFIG_BUSY` หรือ `REVISION_CONFLICT` ไม่บันทึกบางส่วน คำสั่งเดิมที่ payload ตรง
อ่าน receipt เดิมได้ผ่าน `GET /api/v1/tenant-voice/commands/:commandId`
ผล eligibility เป็น projection ที่มี `evaluatedAt` และ queue `configRevision`
ไม่มีการ reserve Agent, เปิด AVAILABLE หรือขอ SIP credential

## Managed runtime

คิว `voiceConfigVersion=1` ที่มี policy version 1 มีค่าการกระจายงานของตัวเอง (AM2.1, #1259) แก้ได้จากแท็บ
"การกระจายงาน" หรือ `PATCH /api/v1/tenant-voice/queues/:id` ด้วย field `distribution` (ส่งครบทุกค่า)

| field | ช่วง | ค่าเริ่มต้น |
| --- | --- | --- |
| `offerTimeoutSec` | 10–60 | 20 |
| `noAnswerRestSec` | 0–600 | 0 |
| `maxWaitSec` (ไม่สั้นกว่า offer) | 15–180 | 60 |
| `limitAction` + `overflowQueueId` | `HANGUP`, `OVERFLOW_QUEUE` | `HANGUP` |
| `routingStrategy` | `LONGEST_AVAILABLE_IDLE`, `LONGEST_SINCE_LAST_INTERACTION`, `ROUND_ROBIN` | `LONGEST_AVAILABLE_IDLE` |
| `priority` | 0–10 มากกว่าได้ก่อน | 0 |
| `slaThresholdSec`, `slaTargetPct` | 5–300, 1–100 | 20, 80 |

สายที่รอครบเวลาย้ายไปคิวสำรองได้ครั้งเดียว แล้วเริ่มนับเวลารอของคิวสำรอง ถ้าคิวสำรองรับสายไม่ได้ สายจะถูกวาง
คิวสำรองเสนอสายให้ Agent ที่พลาดสายนี้ในคิวแรกได้อีก และสายที่ย้ายแล้วนับเป็นของคิวสำรองในรายงาน ประวัติ และ SLA
โดย SLA เริ่มนับจากเวลาที่ย้าย (`interactions.queued_at` ตั้งใหม่) เวลาที่ย้ายและคิวเดิมดูได้จาก event `interaction.overflowed`
เวลาเริ่มของสายที่ย้ายในประวัติลูกค้าและหน้าประเมิน QM จึงเป็นเวลาที่ย้าย ไม่ใช่เวลาที่สายเข้า
ร่องรอยของคิวต้นทางอยู่ที่ event `interaction.overflowed` และ `voice_managed_calls.overflow_from_queue_id`

สายที่ยังไม่ถูกรับรอได้นานสุด 180 + 180 วินาที Kamailio ตั้ง timer ไว้ 370 วินาที จึงต้องขึ้น voice edge ก่อนตั้งเวลารอ
รวมเกิน 60 วินาที ผู้ให้บริการ trunk อาจตัดสายที่ยังไม่ถูกรับก่อนเวลาที่ตั้ง ต้องทดลองกับ trunk จริงของแต่ละราย
Agent ที่ใช้ D-Phone บนมือถือต้องมีเวลาปลุกเครื่องได้ถึง 15 วินาที จึงไม่ควรตั้งเวลาเสนอสายต่ำกว่า 20 วินาที

ลำดับการขึ้นระบบ: migration และ `rls.sql`, voice edge, router/telephony แล้วจึง API และ Console

สายที่เข้าผ่านผังใช้เวลารอและสิ่งที่ทำเมื่อครบเวลาของผัง ส่วนนัดโทรกลับยังใช้ 20/60 วินาที
API และ telephony รุ่นก่อน AM2.1 รับสายเฉพาะคิวที่เป็นค่าเริ่มต้น ต้องตั้งค่าคิวกลับก่อนถอย image

เวลาเริ่มคิว, offer ID, deadline และ Agent
ที่หมดเวลาแล้วถูกบันทึกในฐานข้อมูล การ requeue หรือ restart จึงไม่เริ่ม budget ใหม่
เมื่อรับสายสำเร็จ timer ของคิวไม่ตัดสาย ACTIVE

terminal transition บันทึก durable direct telephony intent ใน transaction เดียวกัน
worker ตรวจ correlation ของ tenant/node/call/offer และยืนยัน caller/B-leg กับ FreeSWITCH
ก่อนยืนยันคำสั่ง ไม่ถือว่า DB ABANDONED หรือ ESL ตอบรับเท่ากับตัดสายจริงแล้ว
เส้นทาง managed นี้ไม่ต้องใช้ Kafka/Redis ส่วน legacy routing คง policy เดิม

`GET /api/v1/tenant-voice/queues/:id/runtime` คืน scoped readiness, policy ของคิว
และ terminal reason ล่าสุดโดยไม่มีเบอร์ผู้โทรหรือ SIP credentials

dev SIP acceptance แบบ isolated ใช้ `pnpm voice:managed-routing:acceptance`
และเก็บหลักฐานของ PostgreSQL, FreeSWITCH กับ SIPp แยกจาก VM UAT

## ตรวจบน sandbox

```sh
pnpm db:migrate
pnpm db:rls
pnpm --filter @d-contact/api exec tsx --test src/tenant-voice-configuration.integration.ts
pnpm --filter @d-contact/router test:integration
pnpm --filter @d-contact/console exec playwright test e2e/voice-configuration.spec.ts
pnpm test:d1-i18n
```

กำหนด `DATABASE_URL` และ `APPLICATION_DATABASE_URL` ของ PostgreSQL sandbox ก่อนรัน
การตรวจ migration ที่มีข้อมูลปน tenant ใช้ PostgreSQL container แยก:

```sh
VOICE_SKILL_TEST_CONTAINER=<sandbox-container> VOICE_SKILL_TEST_USER=postgres \
  pnpm --filter @d-contact/db exec tsx --test src/voice-skill-scope.integration.ts
```

เทสต์นี้สร้างและลบเฉพาะฐานข้อมูลชื่อสุ่มของตน ไม่ควรใช้ container ของ production/UAT

## หลังจบงาน (AM2.2, #1259)

แท็บ "หลังจบงาน" ในรายละเอียดคิวกำหนดชุดผล การบังคับเลือกผล ผลเริ่มต้น เวลาสรุปงาน และแม่แบบโน้ต
แท็บแสดงเมื่อเปิด `DISPOSITIONS` เท่านั้น ค่าอยู่ใน `queue_disposition_settings` และบันทึกผ่าน
`PUT` ของ dispositions API (`expectedUpdatedAt` กันการเขียนทับ มี audit แต่ไม่มีช่องเหตุผล) ไม่ใช่ voice config command
เพราะหน้า "ผลการติดต่อ" แก้ข้อมูลชุดเดียวกัน

- เวลาสรุปงาน 15–1800 วินาที ต้องมีผลเริ่มต้น ใช้กับสายโทรศัพท์แบบ `VOICE_NOTE_V1` ที่จบหลังบันทึกค่าล่าสุดเท่านั้น
- เมื่อหมดเวลา หน้าจอ Agent ส่งสิ่งที่กรอกไว้พร้อม `timedOut: true` ถ้าหน้าจอส่งไม่ได้ ระบบปิดงานเองหลังจากนั้น 75 วินาที
  ด้วยผลเริ่มต้นและโน้ตว่าง (`auto_closed`) แล้วตั้ง Agent เป็นไม่พร้อมรับงาน เพราะถือว่าไม่อยู่หน้าจอ
  (browser ปลุกหน้าที่ซ่อนอยู่เพียงนาทีละครั้ง จึงต้องรอนานกว่าหนึ่งนาที)
- งานที่ระบบปิดเองไม่ส่ง `interaction.outcome_recorded` เพราะไม่มีคนเลือกผล Journey จึงไม่เริ่มจากงานนี้
  แต่ campaign โทรออกแบบ Preview ยังนำผลเริ่มต้นไปใช้กับรายชื่อนั้น
- ทุกครั้งที่บันทึกค่าของคิว แม้แก้แค่แม่แบบหรือบันทึกจากหน้า "ผลการติดต่อ" งานที่จบก่อนหน้านั้นและยังสรุปไม่เสร็จ
  จะไม่มีเวลาจำกัดอีก
- แม่แบบโน้ตยาวไม่เกิน 1,000 ตัวอักษร ข้อความแม่แบบที่ยังไม่ได้แก้ไม่นับเป็นโน้ต
- field ที่ไม่ได้ส่งจะคงค่าเดิม หน้า "ผลการติดต่อ" รุ่นเดิมจึงไม่ล้างค่าเหล่านี้
- Deploy: migration `20261226090000_queue_after_work` → API → Workspace/Console; แอปมือถือรุ่นเดิมไม่แสดงเวลา
  สิ่งที่พิมพ์ค้างในแอปรุ่นเดิมจะหายเมื่อระบบปิดงาน จึงควรอัปเดตแอปก่อนตั้งเวลา
- ถอย API กลับรุ่นเดิม: ปิดเวลาสรุปงานของทุกคิวก่อน ไม่เช่นนั้นการบันทึกคิวจากหน้า "ผลการติดต่อ" จะชน constraint ของฐานข้อมูล
- Migration สร้าง index บน `interactions` โดยไม่ใช้ `CONCURRENTLY` จึงควร deploy ตอนไม่มีสาย

## เวลาทำการของคิว (AM2.3, #1259)

แท็บ “เวลาทำการ” ของคิว managed กำหนดว่าคิวรับสายเมื่อใด และทำอะไรกับสายที่เข้านอกเวลา ค่าอยู่ใน `voice_managed_queue_policies`
(`business_hours_id`, `closed_action`, `closed_queue_id`) และแก้ได้เฉพาะผ่านคำสั่ง `QUEUE_UPDATE` (field `hours`) พร้อมเหตุผล, revision และ audit

| สถานการณ์ | ผล |
| --- | --- |
| คิวไม่ได้เลือกชุดเวลาทำการ (ค่าเริ่มต้นของทุกคิว) | รับสายตลอดเวลา |
| สายเข้าคิวในเวลาทำการ | เสนอให้ Agent ตามปกติ |
| สายเข้านอกเวลา, `HANGUP` | วางสาย เหตุผล `QUEUE_CLOSED` ไม่มีการเสนอสาย |
| สายเข้านอกเวลา, `OVERFLOW_QUEUE` | ย้ายไปคิวที่เลือกหนึ่งครั้ง ใช้เวลารอของคิวนั้น ถ้าคิวนั้นปิดหรือรับสายไม่ได้ จะวางสาย |
| คิวปิดขณะสายรออยู่ | สายรอต่อและยังเสนอให้ Agent |
| คิวสำรองของ AM2.1 ปิดอยู่ตอนสายรอครบเวลา | ไม่ย้าย วางสายด้วยเหตุผลเดิม |
| เบอร์ผูกกับผัง | ไม่ตรวจเวลาทำการของคิว ผังเป็นเจ้าของเส้นทาง (ADR-042) |
| ผังเริ่มทำงานไม่ได้ และสายตกมาที่คิวของเบอร์ | ตรวจเวลาทำการของคิว |
| ชุดเวลาทำการถูกปิดใช้งาน หรือเขตเวลาในชุดใช้ไม่ได้ | ถือว่าเปิด เพื่อไม่ให้ลูกค้าทุกสายถูกวาง |

- เลือกได้เฉพาะชุดที่เปิดใช้งาน ชุดที่คิวใช้อยู่ลบหรือปิดการใช้งานไม่ได้ และหน้า “เวลาทำการ” แสดงชื่อคิวที่ใช้
- ทุกครั้งที่สายเข้าคิวที่ปิด มี event `interaction.queue_closed` ในประวัติของสาย
- ยังไม่มีข้อความเสียงก่อนวางสาย (รอเสียงของคิวใน AM2.5) และยังไม่มีชุดเวลาทำการเริ่มต้นของ tenant: คิวที่ไม่ได้เลือกชุดยังรับสายตลอดเวลา
- ลำดับขึ้นระบบ: migration และ `rls.sql` → router → API → Console ก่อนถอย router หรือ API กลับรุ่นเดิม ให้ตั้งทุกคิวเป็น “ตลอดเวลา” ตอนที่คิวไม่มีสาย:
  router รุ่นเดิมไม่ตรวจเวลาทำการ ส่วน API รุ่นเดิมยอมปิดใช้งานชุดที่คิวใช้อยู่ และตอบ 500 เมื่อลบชุดนั้น
- สถิติ: สายที่ถูกวางเพราะคิวปิดจบเป็น `ABANDONED` ในประวัติของสาย แต่สถิติและพยากรณ์ของ WFM ไม่นับเป็นสายเข้าหรือสายทิ้ง แยกจาก `terminal_reason='QUEUE_CLOSED'`
- การย้ายเพราะคิวปิดนับเป็นการย้ายครั้งเดียวของสายเหมือน AM2.1 (`overflow_from_queue_id`, event `interaction.overflowed`) สายจึงไม่ย้ายต่อไปคิวสำรองของคิวปลายทาง

## บันทึกเสียงและถอดความ (AM2.4, #1259)

แท็บ "บันทึกเสียง" ของคิว managed ตั้งสองอย่าง มีผลกับสายถัดไป และบันทึกผ่านคำสั่ง `QUEUE_UPDATE` เดิม (ต้องมีเหตุผล และแก้ไม่ได้ขณะมีสาย)

| ค่า | field ใน PATCH คิว | กติกา |
| --- | --- | --- |
| บันทึกเสียงสาย | `recordingEnabled` | ย้ายมาจากแท็บ "ทั่วไป" |
| ถอดความทุกสายอัตโนมัติ | `transcription: { mode: 'OFF' \| 'AUTOMATIC', language: 'th-TH' \| 'en-US' }` | ต้องบันทึกเสียงด้วย ไม่งั้นตอบ `VALIDATION_FAILED`; เปิดได้เมื่อ API ตั้ง `QM_TRANSCRIPTION=on` ไม่งั้นตอบ `CAPABILITY_NOT_READY` |

- เปิด `QM_TRANSCRIPTION=on` เฉพาะระบบที่รัน QM worker (`apps/qm`) คิวที่เปิดถอดความไว้แล้วแก้ภาษาหรือปิดได้เสมอ
- คิว managed ไม่ส่ง `interaction.ended` เข้า Kafka router จึงเขียน `transcription: 'AUTOMATIC'` ลง `interaction_events` ใน transaction ที่จบสาย
  แล้ว QM worker กวาดทุก 15 วินาที (`apps/qm/src/managed-call-sweep.ts`) รอบแรกหลังเริ่มย้อนหลัง 24 ชั่วโมง รอบถัดไปซ้อนกัน 15 นาที หนึ่งสายมี job เดียว
- ถ้า worker หยุดเกิน 24 ชั่วโมง สายที่จบก่อนหน้านั้นไม่ถูกถอดความและไม่มีแจ้งเตือน `QM_TRANSCRIPTION=off` กันเฉพาะการเปิดใหม่ ไม่หยุดคิวที่เปิดไว้แล้ว
- ถ้าปิดถอดความก่อน worker กวาดถึง สายนั้นไม่ถูกถอดความ เว้นแต่เปิดกลับภายในช่วงที่ยังกวาดอยู่ ส่วน job ที่สร้างแล้วทำงานต่อจนจบ
- สายนัดโทรกลับของคิวถูกบันทึกและถอดความเหมือนสายเข้า สายที่จบในผังก่อนถึง Agent ไม่ถูกถอดความ
- auto QM และโหมด `MANUAL` ยังใช้กับคิว managed ไม่ได้
- ลำดับ deploy: migration → router และ telephony → QM worker → API → Console
  router รุ่นเดิมไม่รับสายของคิวที่เปิดถอดความ ก่อนถอย router จึงต้องปิดถอดความทุกคิว
- ยังไม่อยู่ในหน้าจอเพราะยังไม่มีผลกับคิว managed: ประกาศแจ้งการบันทึก (รอคลังเสียง AM10), อายุการเก็บ (รอ AM7) และ Agent ฟังหรือดาวน์โหลดของตัวเอง

### Agent หยุดบันทึกชั่วคราว

Admin เปิด "ให้ Agent หยุดบันทึกชั่วคราวได้" (`recordingPauseEnabled` ใน PATCH คิว) แล้ว Workspace แสดงปุ่มระหว่างสายที่คุยอยู่

1. Workspace เรียก `POST /api/v1/recordings/interactions/:interactionId/pause` หรือ `/resume`
2. API จดช่วงที่ขอลง `pause_intervals`, ตั้ง `recordings.capture_state='PENDING'` พร้อมเพิ่มเลขลำดับ `capture_request` และส่งคำสั่งพร้อม `recordingId` ไปที่ Telephony
3. Telephony อ่านสถานะที่ต้องการจากฐาน สั่ง FreeSWITCH (`uuid_record pause|resume`) และเขียน `capture_state` กับ audit `PAUSE_CONFIRMED` หรือ `RESUME_CONFIRMED` เมื่อได้ `+OK` และเลขลำดับยังตรงเท่านั้น
4. API รอคำยืนยันสูงสุด 5 วินาที แล้วตอบ `confirmed` ถ้าเป็น `false` หน้าจอบอก Agent ว่าอย่าเพิ่งให้ลูกค้าบอกข้อมูล และกดซ้ำได้

- ช่วงที่หยุดไม่อยู่ในไฟล์เสียง ไฟล์จึงสั้นกว่าเวลาคุย ตรวจความถี่ในไฟล์จาก FreeSWITCH 1.11.3 แล้ว เสียงทั้งสองฝั่งหายครบทั้ง `STEREO` และ `PER_LEG`
- audit `PAUSED`/`RESUMED` และ `pause_intervals` คือสิ่งที่ Agent ขอ ผู้ตรวจต้องดู `PAUSE_CONFIRMED` จึงรู้ว่าหยุดจริงและเมื่อไร
- `status` ในคำตอบของ API คือสิ่งที่ขอ ให้ดู `confirmed` เสมอ
- สถานะซ้ำไม่ตอบ 409 แล้ว แต่ส่งคำสั่งซ้ำให้
- หน้า interaction review ของ auto-QM ยังไม่แสดงช่วงที่หยุด เพราะอ่าน `pause_intervals` คนละรูปแบบ (มีอยู่ก่อนงานนี้)
- ไม่ต้องเปิด `recordingAgentSelfAccess` อีกต่อไป สิทธิ์ฟังเสียงตัวเองกับสิทธิ์หยุดบันทึกแยกกัน มีผลกับคิว legacy ด้วย
- ถ้า Telephony ยังเป็นรุ่นเดิม คำสั่งทำงานแต่ไม่มีคำยืนยัน Agent จึงเห็นว่า "ยังยืนยันไม่ได้" ให้ deploy Telephony ก่อน API
- ปุ่มยังไม่มีในแอป D-Phone มือถือ และระบบไม่บันทึกต่อให้เองถ้า Agent ลืมกด

## การโอนสายของคิว (T6, #1267)

แท็บ “การโอน” ของคิว managed กำหนดว่า Agent ที่คุยสายของคิวนี้โอนสายไปที่ใดได้ ค่าอยู่ใน `voice_managed_queue_policies`
(`transfer_queues`, `transfer_queue_ids`, `transfer_agents`, `transfer_team_ids`) และแก้ผ่านคำสั่ง `QUEUE_UPDATE` (field `transfers`)

| ค่า | โอนเข้าคิว (`queues`) | คุยกับ Agent ก่อนโอน (`agents`) |
| --- | --- | --- |
| `ALL` (ค่าเริ่มต้นของทุกคิว) | ทุกคิวเสียง managed | Agent ทุกทีม |
| `LISTED` | เฉพาะคิวใน `queueIds` | เฉพาะ Agent ของทีมใน `teamIds` (คนที่ไม่มีทีมไม่อยู่ในรายการใด) |
| `NONE` | ปิดทางนี้ | ปิดทางนี้ |

- ใช้ค่าของคิวที่ถือสายอยู่ตอนนั้น สายที่โอนต่อมาอีกคิวจึงใช้ค่าของคิวใหม่
- Router เป็นคนบังคับทั้งตอนแสดงรายการและตอนขอโอน ขอไปปลายทางที่ไม่อนุญาตได้ `TRANSFER_TARGET_UNKNOWN` และสายไม่ถูกแตะ
- Workspace ซ่อนแท็บของทางที่ปิด ถ้าปิดทั้งสองทาง ปุ่มโอนสายกดไม่ได้และบอกว่า “คิวนี้ไม่เปิดให้โอนสาย”
- ไม่มีผลกับการย้ายสายของระบบ: คิวสำรอง, เมื่อคิวปิด และการกลับเข้าคิวเดิมเมื่อ Agent หลุด
- ตั้งค่าได้เฉพาะเมื่อ API เปิด `CALL_TRANSFER=on` ถ้าปิดจะไม่มีแท็บและ API ตอบ `CAPABILITY_NOT_READY`
- การคัดลอกคิวคัดลอกค่านี้ด้วย
- deploy: migration `20261231120000_queue_transfer_targets` และ `rls.sql` → Telephony/Router → API → Console และ Workspace
  ลำดับแรกเป็นข้อบังคับ: API และ Router รุ่นใหม่บนฐานที่ยังไม่มี migration จะอ่านค่าคิวไม่ได้
- rollback: ไม่ต้องถอย migration แต่ API เป็นตัวบังคับข้อจำกัด ระหว่างที่ API เป็นรุ่นก่อน T6 Agent จะโอนได้ทุกปลายทาง
  แม้ฐานยังเก็บค่าที่ตั้งไว้ ข้อจำกัดกลับมามีผลเมื่อขึ้นรุ่นใหม่

## AM2.6: ผ่อนเงื่อนไขทักษะและคัดลอกคิว

### ผ่อนเงื่อนไขทักษะ

ค่าอยู่ในแท็บการกระจายงาน (`distribution.skillRelaxAfterSec`, `distribution.skillRelaxBy`) คิวเดิมได้ค่า 0 คือไม่ผ่อน

- เมื่อสายรอในคิวครบเวลา ระบบรับ Agent ที่ระดับต่ำกว่าที่ต้องการได้ตามจำนวนระดับที่ตั้ง ต่ำสุดคือระดับ 1 Agent ที่ไม่มีทักษะนั้นยังไม่ได้รับสาย
- เวลาต้องน้อยกว่าเวลารอสูงสุด สายที่ย้ายไปคิวสำรองเริ่มนับใหม่ตามค่าของคิวนั้น
- Agent ที่ระดับครบยังได้สายก่อนเสมอ ระบบเสนอคนที่ระดับต่ำกว่าเมื่อไม่มีคนที่ครบว่างอยู่
- event `interaction.assigned` มี `skillsRelaxedBy` เฉพาะเมื่อ Agent ที่ได้สายมีระดับไม่ครบ
- `GET /eligibility` ตอบ `eligibleAfterSec` ของ Agent ที่รับสายได้หลังผ่อนเท่านั้น
- สายจาก Flow ใช้เวลารอของขั้นเข้าคิวใน Flow ไม่ใช่เวลารอสูงสุดของคิว ถ้าสั้นกว่าเวลาผ่อน การผ่อนจะไม่เกิด
- เงื่อนไขสถานะคิวใน Flow นับเฉพาะ Agent ที่รับสายได้ทันที จึงไม่นับคนที่ต้องรอผ่อนก่อน
- Console รุ่นเก่าที่ไม่ส่งสองค่านี้ไม่ทำให้ค่าที่บันทึกไว้หาย
- deploy: migration และ `rls.sql` → router → API → Console ลำดับแรกเป็นข้อบังคับ: router รุ่นใหม่บนฐานที่ยังไม่มี migration จะอ่านค่าคิวไม่ได้และจัดสายทั้ง tenant ไม่ได้

### คัดลอกคิว

ปุ่ม "คัดลอกคิวนี้" สร้างคิวใหม่ด้วยคำสั่งเดิมทีละส่วน: สร้างคิว, การตั้งค่า (การกระจายงาน เวลาทำการ การโอน บันทึกเสียง ถอดความ), ทักษะ และหลังจบงาน แต่ละส่วนมีการตรวจและ audit ของตัวเอง

- คิวใหม่ปิดอยู่เสมอ สำเนาที่ยังไม่ครบจึงไม่รับสาย กด "ลองต่อ" จะทำเฉพาะส่วนที่เหลือ
- ถ้าออกจากหน้าก่อนครบ หน้าของคิวใหม่จะบอกส่วนที่ขาดและให้ทำต่อ ความคืบหน้าเก็บในแท็บเบราว์เซอร์นั้น (`sessionStorage`) ไม่อยู่บน server แท็บหรือเครื่องอื่นจึงไม่เห็นคำเตือน
- ขณะทีมมีสายค้าง server ตอบ `CONFIG_BUSY` หลังสร้างคิวแล้ว ให้ทำต่อเมื่อสายจบ
- ไม่คัดลอกหมายเลขโทรเข้า ไม่คัดลอกทักษะเมื่อเลือกคนละทีม และปิดถอดความเมื่อระบบใช้แบบเดียวกับคิวต้นทางไม่ได้ ถ้าผลการติดต่อเริ่มต้นถูกปิดใช้แล้ว จะไม่คัดลอกค่านั้นกับเวลาจำกัดหลังจบงาน ทุกกรณีนี้หน้าจอบอกเมื่อเสร็จ

### ยังไม่ทำ: ปลายทางที่โอนได้

ระบบยังไม่มีการโอนสายเลย ทั้งใน router, Telephony และ Workspace หน้าตั้งค่าจึงจะไม่มีผล ต้องทำการโอนสายก่อนแล้วค่อยเพิ่มข้อจำกัดต่อคิว
