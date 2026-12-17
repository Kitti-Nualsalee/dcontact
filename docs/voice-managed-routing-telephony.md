# Managed routing ใน telephony หลัก (หลาย tenant)

Authority: [#979](https://github.com/Kitti-Nualsalee/dcontact/issues/979) ต่อจาก [#977](https://github.com/Kitti-Nualsalee/dcontact/issues/977)

คิวที่ Admin สร้างใน Console เป็น managed routing v1 (`voiceConfigVersion=1`) เสมอ และ legacy router ปฏิเสธคิวแบบนี้
(`VOICE_CONFIG_V1_REQUIRED`) เดิม `ManagedVoiceRuntime` ต่อกับ FreeSWITCH ได้เฉพาะใน `e1-sandbox-main` ซึ่งรับ tenant เดียว
และ SIP domain เดียวต่อ process งานนี้เพิ่ม managed runtime ให้ `apps/telephony/src/main.ts` ซึ่ง dev และ Solo ใช้ แบบรับหลาย tenant
ใน process เดียว

## เปิดใช้

| env | ค่า | หมายเหตุ |
| --- | --- | --- |
| `TELEPHONY_MANAGED_VOICE_ENABLED` | `true` | ปิดโดยปริยาย ถ้าไม่ตั้งเป็น `true` ตรงตัว `main.ts` ทำงานแบบเดิมทุกอย่าง |
| `TELEPHONY_NODE_ID` | เช่น `fs-local`, `fs-solo` | ต้องตรงกับ `telephonyNodeId` ใน `destination_pool` ของ tenant ที่ operator จองเบอร์ไว้ |
| `APPLICATION_DATABASE_URL` | role `dcontact_app` | managed runtime ใช้ค่านี้ (ไม่มีจึงใช้ `DATABASE_URL`) เพราะ trigger ของ managed runtime ตรวจ role นี้ |

Solo UAT เปิด flag แล้วตาม owner สั่ง (22 พ.ย. 2569, ค่าใน `solo.env` แล้ว restart service `telephony`)

## สิ่งที่ทำเมื่อเปิด

- **Readiness**: ทุก 1 วินาทีตรวจ `api status` ของ FreeSWITCH แล้วส่ง heartbeat ลง `voice_managed_runtime_readiness`
  ให้ทุก tenant ที่ `ACTIVE` บน node นี้ (TTL 15 วินาที) Console จึงไม่แสดง `CAPABILITY_NOT_READY` และเปิดคิว/เบอร์ได้
  จะประกาศ readiness หลัง FreeSWITCH ยืนยันการ subscribe event แล้วเท่านั้น และถอน readiness ทันทีเมื่อได้ SIGTERM หรือ ESL หลุด
  (ESL หลุดแล้ว process ออกด้วย exit 1 ให้ restart policy เริ่มใหม่ ตามแบบ `e1-sandbox-main`)
- **Tick และ dispatch**: ทุก 1 วินาทีเดิน timer ของสาย (ค่าต่อคิว เริ่มต้น offer 20 วินาที รอรวม 60 วินาที) และส่งคำสั่งที่ค้างให้ FreeSWITCH ต่อ tenant
  tenant ที่เคย ACTIVE ใน process นี้ยัง tick ต่อแม้ถูกพัก เพื่อให้สายที่ค้างถึง deadline และถูกวาง
- **ลำดับ event**: event ของสายเดียวกัน (สายลูกค้าและขา Agent ที่มี `dcontact_call_uuid` ชี้สายลูกค้า) ประมวลตามลำดับ
  สายต่างกันประมวลพร้อมกัน งานช้าของสายหนึ่ง เช่น archive เสียงของสาย legacy ขึ้น S3 หรือ Kafka ช้า จึงไม่ขวางสายอื่น
- **แยก event**: แยกก่อนส่ง legacy router ผ่าน Kafka
  - ขาที่มี `dcontact_offer_id` (ขา Agent และขาลูกค้าหลังตั้ง offer) ไป managed runtime ของ tenant บนช่องสาย ไม่ส่ง Kafka
  - สายฝั่งลูกค้าที่เบอร์ผูกคิว managed v1 (`call.created` ที่ runtime รับ) และ event ต่อจากนั้นของสายนั้น ไป managed runtime
  - คิว legacy, outbound delivery และ event อื่นของสาย legacy ส่ง Kafka ตามเดิม รวม recording lifecycle
  - **บันทึกเสียงของสาย managed (#991)**: หลัง managed runtime รับ event แล้ว `ManagedRecordingTrigger`
    (`managed-voice-recording.ts`) แปลง `CHANNEL_BRIDGE` ที่ผูกสายลูกค้ากับ Agent เป็น `call.answered` และ
    `CHANNEL_HANGUP_COMPLETE` ของขาลูกค้าเป็น `call.hangup` แล้วเรียก `publishTelephonyCallEvent` ที่ publish เป็น no-op
    (ไม่ส่ง Kafka) วงจร recording เดิมจึงทำงานเหมือน legacy: หา interaction จาก `externalId = call uuid ลูกค้า`
    เช็ก `queue.recordingEnabled` แล้วสร้างแถว recording, uuid_record และ archive หลังวางสาย bridge ซ้ำจากสองขาไม่เริ่มซ้ำ
  - ถ้า managed runtime ล้มกับสายใหม่ จะลองซ้ำหนึ่งครั้ง ถ้ายังล้มสายนั้นไป legacy เพื่อไม่ให้คิวเดิมเสียเพราะ managed
  - subscribe `CHANNEL_ANSWER` เพิ่ม (managed ต้องรู้ว่า Agent รับ offer) และไม่ส่ง event นี้ให้ legacy
- **SIP domain ต่อ tenant**: `FreeSwitchManagedVoiceAdapter` หา domain จาก `tenants.sip_domain` ทีละคำสั่ง (แคช 30 วินาที)
  และ originate ไป `user/<extension>@<domain ของ tenant>` ไม่ใช้ `FREESWITCH_SIP_DOMAIN`
  ก่อนผูกช่องสายของลูกค้ากับ tenant (`bindCaller`) ตรวจว่า `domain_name` ของช่องสายตรงกับ domain ของ tenant นั้น
  ไม่ตรงคือไม่ผูกและไม่ originate (คำสั่งค้าง `DIRECT_PORT_UNCONFIRMED` จนสายหมดเวลา)
  originate ใช้ได้เฉพาะ tenant ที่ ACTIVE ส่วนการตรวจช่องสายใช้ domain แม้ tenant ถูกพัก คำสั่งวางสายของสายที่ค้างจึงยังทำงาน
  เมื่อคำสั่งล้ม จะ log สาเหตุจริงครั้งเดียวต่อคำสั่ง (runtime เก็บแค่ `DIRECT_PORT_UNCONFIRMED`)
- **Answer ลูกค้าตอน bridge**: adapter สั่ง `uuid_answer` ขาลูกค้าก่อน `uuid_bridge` เพราะ context `pstn` park สายโดยไม่ answer
  ถ้า bridge ขาที่ยังไม่ answer FreeSWITCH ตัดลูกค้าด้วย `DESTINATION_OUT_OF_ORDER` (ลูกค้าได้ 502) เปลี่ยนนี้มีผลกับ `e1-sandbox-main` ด้วย
  และตรงกับนโยบายที่ลูกค้ารอแบบ pre-answer จนกว่า Agent จะรับ

## ผลตรวจ — 22 พ.ย. 2569

- unit ของ telephony 87 รายการ รวมการแยก event managed/legacy, คิวต่อสาย, directory ของ SIP domain และ adapter ต่อ tenant
- integration ของ telephony 5 รายการบนฐานแยก `dcontact_979` รายการใหม่ใช้ ESL จำลองแบบ TCP กับฐานจริง:
  heartbeat แยกต่อ tenant หลังยืนยัน subscription, offer ของสอง tenant ใช้ domain ของตัวเอง, สายที่ domain ไม่ตรง tenant
  ไม่ถูกผูกหรือ originate และ stop ถอน readiness ทันที
- ทดลองบน dev stack (FreeSWITCH dev, Redpanda, API บน `dcontact_979` ซึ่งคัดลอกจาก `dcontact_977`) ด้วย `main.ts` ผ่าน tsx และ SIPp
  - tenant `onboard977` คิว Support Line เบอร์ 2000 ที่ Admin สร้างใน Console ระหว่าง #977: `managedRuntimeReady` ของ API เป็น `true`
    สายจาก SIPp ผ่าน trunk `pstn-sim` พร้อม `X-DContact-Domain` ถึง Agent 1100 ภายใน 1 วินาที Agent รับ ลูกค้าได้ 200 OK
    คุย 15 วินาทีแล้ววาง interaction เป็น `WRAPUP` และไม่มี event ของสายนี้ใน `dc.telephony.events`
  - ไม่มี Agent ว่าง: สายอยู่ในคิวจนครบ 60 วินาทีแล้วถูกวาง (`PREANSWER_DEADLINE_EXCEEDED`); Agent ไม่รับ: offer หมดเวลา 20 วินาที
  - คิว legacy ของ tenant `demo` (seed) เบอร์ 2000 ขณะเปิด flag: Kafka router รับสายและ Agent 1000 รับคุยได้ตามเดิม
  - ปิด flag: ไม่มี heartbeat และคิว legacy ของ `demo` รับสายได้เหมือนเดิม
  - หลังเปลี่ยนเป็นคิวต่อสายตามผลรีวิว ทดลองซ้ำทั้งสาย managed ของ `onboard977` และสาย legacy ของ `demo` ผ่าน

## ข้อจำกัด

- คิว managed บันทึกเสียงได้ (#991): Admin เปิด `recordingEnabled` ในหน้ารายละเอียดคิว (คำสั่ง `PATCH /api/v1/tenant-voice/queues/:id`)
  Supervisor ฟัง (#967) และประเมินโดยคน (#971) ได้ แต่การเปิดคิว/เบอร์ managed ยังต้องปิด auto QM และ transcription
  (`dc_voice_managed_activation_check`) และการแก้ recording ทำไม่ได้ขณะคิวมีสายค้าง (`CONFIG_BUSY`) ผลมีกับสายถัดไป
  ตั้งแต่ AM2.4 (#1259) โหมดถอดความ `AUTOMATIC` ใช้ได้ด้วย ดู [เอกสารตั้งค่าคิว](tenant-voice-configuration.md)
  ทดลองสายจริงบน FreeSWITCH dev แล้ว (22 พ.ย. 2569, ฐานแยก `dcontact_991call` คัดลอกจาก `dcontact_979`, SIPp เป็นลูกค้าและ Agent 1100):
  - คิว Support Line เปิดบันทึก: Agent รับ คุย 15 วินาที ลูกค้าวาง แถว `recordings` เริ่มตอน bridge มี `endedAt` และ `archivedAt`
    ไฟล์ WAV สเตอริโอ 8 kHz ยาวประมาณ 15 วินาทีอยู่ใน object storage และมี handling attribution ของทีมที่รับสาย
  - ปิดบันทึกแล้วโทรซ้ำ: Agent รับสายได้ตามเดิมและไม่มีแถว recording
  - การทดลองนี้พบว่า `createCall` ของ managed runtime ใน router ยังกันคิวที่เปิดบันทึก ทำให้สายไป legacy แก้แล้วในงานเดียวกัน
- Agent ในการทดลองเป็น SIPp ที่ลงทะเบียนด้วย SIP credential/work-session lease ที่สร้างลงฐานแยกโดยตรง และตั้งสถานะ AVAILABLE
  และปิด wrap-up ผ่านฐาน ไม่ได้ผ่าน Workspace/dphone (ส่วนนั้นผ่านแล้วใน #977) ไม่ได้ตรวจเสียงสองทาง
- ผลจบหลัง bridge แยกฝ่ายที่วางจาก `sip_hangup_disposition` ของขาที่ event มาถึงก่อน: ขาลูกค้า `recv_*` หรือขา Agent `send_*`
  เป็น `CALLER_HANGUP` ส่วนกรณีกลับกันเป็น `AGENT_HANGUP` ถ้าไม่มี disposition (เช่น telephony รุ่นเก่า) ยังเป็น `AGENT_HANGUP` ตามเดิม
  `send_*` นับเฉพาะเมื่อ `Hangup-Cause` เป็น `NORMAL_CLEARING` ระบบวางเองระหว่างคุย (media timeout, `uuid_kill`, shutdown)
  จึงไม่มีฝ่ายที่วางและเป็น `AGENT_HANGUP` ส่วนสายที่ปิดผ่าน reconcile หลัง event หาย (เช่นข้าม restart) ก็เป็น `AGENT_HANGUP`
  ต้อง migrate ก่อนเริ่ม router รุ่นนี้ (`solo-uat.sh app` ทำตามลำดับนี้อยู่แล้ว) ถ้า rollback ให้ย้อนเฉพาะโค้ดและคง CHECK ใหม่ไว้
- ถ้า runtime ไม่รับสายใหม่ ไม่ว่าจะล้มทั้งสองครั้ง หรือไม่สร้างสายเพราะเบอร์ปิดอยู่หรือไม่อยู่ใน `destination_pool` ของ node นี้ telephony ตรวจ `voice_destinations` ของ tenant นั้น (ผ่าน RLS)
  ถ้าเบอร์ผูกกับคิว managed v1 จะวางสายลูกค้าด้วย `uuid_kill ... NORMAL_TEMPORARY_FAILURE` แทนการส่งให้ legacy
  ซึ่งปฏิเสธคิว managed (`VOICE_CONFIG_V1_REQUIRED`) และทิ้งลูกค้า park ไม่มีเพดาน ถ้าตรวจเบอร์ไม่ได้ (เช่น ฐานล่ม)
  สายยังไป legacy ตามเดิม ลูกค้าได้สัญญาณล้มทันทีแทนการรอ ยังไม่มีข้อความเสียงแจ้งก่อนวาง
  event ถัดไปของสายที่วางแล้ว (PARK, HANGUP) ถูกข้าม เพื่อไม่ให้ PARK กลายเป็น `call.created` ซ้ำ
  ถ้า `uuid_kill` ไม่สำเร็จและ channel ยังอยู่ สายยังไป legacy ตามเดิม
  ตอนเปิด flag สายใหม่ของคิว legacy ทุกสายมีการค้น `voice_destinations` เพิ่มหนึ่งครั้ง (legacy router ก็ค้นเงื่อนไขเดียวกันอยู่แล้ว)
- รายชื่อสาย managed อยู่ในหน่วยความจำ ตอน start telephony โหลดสายของ node นี้ที่ยัง QUEUED/ASSIGNED/ACTIVE กลับจาก
  `voice_managed_calls` ต่อ tenant ที่ ACTIVE (ผ่าน RLS) ทำให้ `DTMF`/`DETECTED_SPEECH` ของสายที่ค้างข้าม restart ไม่หลุดไป Kafka
  ยังมีช่วงสั้น ๆ ระหว่าง start กับโหลดเสร็จที่ event ของสายค้างอาจหลุดไป legacy ได้ และสายที่ channel หายไปตอน telephony ล่ม
  ค้างในรายชื่อจน runtime ปิดสายตามเพดานเวลา
- เปิดกลับหลังถูก kill (#1315): telephony เชื่อม FreeSWITCH ทันที ไม่รอเข้ากลุ่ม Kafka ซึ่งใช้ราว 30 วินาทีเพราะต้องรอ session ของตัวเดิมหมดอายุ
  - วัดด้วย `pnpm voice:telephony-start:acceptance` (FreeSWITCH, Kafka และ PostgreSQL จริงบนเครื่อง dev): เวลาเชื่อม FreeSWITCH จาก 28.9 วินาทีเหลือ 0.3 วินาที เวลาจนลูกค้ากับ Agent ได้ยินกันต้องวัดบน Solo
  - คำสั่งที่มาทาง Kafka (สาย legacy การพักการบันทึกเสียง การตัดสาย Phone และการล้างการลงทะเบียน SIP) ยังรอเข้ากลุ่มเหมือนเดิม
  - FreeSWITCH ยังไม่ขึ้น: telephony ลองเชื่อมใหม่ทุกวินาทีจนเชื่อมได้ครั้งแรก ไม่ออกแล้ว restart วน (#1123) ถ้ารหัส ESL ผิดหรือ ACL ปฏิเสธจะ log แล้วออก
    เมื่อเปิด managed และหลุดหลังเชื่อมแล้ว ยังถอน readiness และ restart หนึ่งครั้งเหมือนเดิม
  - log บอกเวลานับจาก process เริ่ม: `FreeSWITCH connected` และ `Kafka commands joined`
- restart ขณะเครื่องของ Agent กำลังดัง: หลังเชื่อม FreeSWITCH แล้ว telephony อ่านสถานะของทุกขาที่ยังรอรับหนึ่งครั้งก่อนส่งคำสั่งใด ๆ
  (`recoverRinging`, ตัวแปร `answered_time` ของขา) ครอบสายเข้าคิว นัดโทรกลับ/Preview และการคุยก่อนโอน
  - Agent รับแล้ว: ต่อกับลูกค้าทันที แม้เลยเวลา offer แล้ว เพราะ FreeSWITCH ตัดขาที่ไม่รับตามเวลาเดียวกัน ขาที่รับแล้วจึงรับทันเวลาเสมอ
  - ลูกค้าวางไปแล้ว: จบเป็น `CALLER_CANCELLED` และคืน Agent
  - ระหว่างที่ยังอ่านไม่ได้ ตัวนับเวลาของ tenant นั้นพักไว้ไม่เกิน 30 วินาทีหลังเชื่อม FreeSWITCH ครั้งแรก
    แล้วเลิกอ่านและทำงานต่อตามปกติ log บอก tenant, callUuid และสาเหตุของสายที่อ่านไม่ได้
- โทรไปไม่ถึงเครื่องของ Agent (#1316): FreeSWITCH ตอบ `bgapi originate` ทันทีด้วยสาเหตุ เช่น `USER_NOT_REGISTERED` หรือ `NORMAL_TEMPORARY_FAILURE`
  โดยไม่สร้างขา telephony จึงส่ง `call.hangup` พร้อม `unreached` (สาเหตุ) ให้ runtime แทน event ที่ไม่มีวันมา
  - offer จบเป็น `UNREACHED` และหา Agent คนถัดไปทันที ไม่รอหมดเวลา offer ส่วนนัดโทรกลับ/Preview และการคุยก่อนโอนจบทันทีด้วยเหตุผลเดิม
  - Agent คนเดิมพัก 5 วินาทีแล้วถูกเสนอสายเดิมได้อีก แต่ไม่เกิน 3 ครั้งต่อนาที จึงไม่วนอยู่ที่คนเดียว
  - ถ้า Agent รับงานผ่าน D-Phone และเครื่องรายงานว่า SIP ยังไม่ `REGISTERED` สายเข้าคิวจะไม่ถูกเสนอให้คนนั้นตั้งแต่แรก
    Agent ที่ใช้ Softphone ในเบราว์เซอร์ไม่มีรายงานนี้ จึงอาศัยข้อแรกอย่างเดียว
  - Agent กดปฏิเสธเองยังรอหมดเวลา offer เหมือนเดิม และถ้าผล originate หาย (เช่น telephony restart) ก็รอหมดเวลาเหมือนเดิม
  - รัน migration `20270102090000_voice_offer_unreached` ก่อนขึ้น telephony รุ่นนี้ ถ้ายังไม่รัน offer จะรอหมดเวลาแบบเดิมและ log `managed unreached phone failed`
- ผล originate หายไปกับ telephony ที่ตาย: `offer.cancel` รอจนเลยเวลา offer 10 วินาที (`ORIGINATE_OVER_MS`) ถ้ายังไม่มีขานั้นจึงถือว่าไม่มีทางเกิดแล้ว
  ตั้ง marker เป็น `SETTLED` และคืน Agent ก่อนถึงเวลานั้นยังเป็น `MANAGED_VOICE_ORIGINATE_OUTCOME_UNKNOWN` เพราะขาอาจมาช้า
  ใช้เวลาเดียวกันแม้ลูกค้าวางหรือยกเลิกก่อนหมดเวลา Agent จึงค้าง `RESERVED` ได้นานสุดเวลาเรียกของคิวบวก 10 วินาที (ไม่เกิน 70 วินาที)
  ลูกค้ายังอยู่ในคิวแต่ไม่ถูกเสนอ Agent คนถัดไปจนกว่าจะยืนยัน คำสั่งที่ค้างจากรุ่นก่อนจบเองด้วยกติกานี้
- ตัวตรวจสาย `ACTIVE` ทุกวินาที (`reconcileActive`) ปิดสายเองเมื่อขาเดิมหายติดต่อกัน 2 วินาที (`MISSING_LEG_MS`) เพื่อให้ event วางสาย
  ซึ่งบอกว่าใครวางมาถึงก่อน เดิมปิดทันทีที่เห็นขาหาย จึงบางครั้งบันทึก `AGENT_HANGUP` ทั้งที่ลูกค้าวาง แม้ไม่มีการ restart
  ระหว่างรอเมื่อขาลูกค้าหาย คำสั่งที่ค้างทุกชนิดของสายนั้น (เช่น `transfer.hold`, `offer.cancel`, `leg.hangup`) ยังไม่ส่ง
  เพราะคำตอบว่าลูกค้าไม่อยู่จะปิดสายโดยไม่รู้ว่าใครวาง สายอื่นไม่ถูกพักตาม และสายโทรกลับไม่พักเพราะขาลูกค้าอาจยังไม่เกิด
  ถ้าขาอื่นหายตามมาระหว่างรอ เวลา 2 วินาทีเริ่มนับใหม่ Agent ที่รอคำสั่งเหล่านั้นปล่อยจึงว่างช้าลงไม่กี่วินาที แต่ไม่ค้างตลอด
  ยังเหลือช่วงแคบ ๆ ที่ลูกค้าวางหลังอ่านขาแล้วแต่ก่อนคำสั่งโอนไปถึง FreeSWITCH ซึ่งยังบันทึกเป็น `AGENT_HANGUP` ได้
  กติกาเดียวกันใช้กับขาที่หายระหว่างคุยก่อนโอน ถ้า event หายจริง สายจบช้าลงประมาณ 2–3 วินาทีและยังเป็น `AGENT_HANGUP` เพราะไม่มีหลักฐานว่าใครวาง
- เมื่อเปิด flag ทุก event ของสาย legacy ต้องผ่าน transaction ของ managed runtime (advisory lock ต่อ tenant) ก่อน และ container
  มี PrismaClient เพิ่ม 2 ตัว วัดบน Solo แล้ว (27 พ.ย. 2569, release `10151dec6f08`, 2 tenant ที่ ACTIVE, VM app 2 vCPU):
  telephony ใช้ memory ประมาณ 81 MiB จาก `mem_limit` 384 MiB ไม่มี restart/OOM, CPU ตอนว่าง 13–16% ของหนึ่ง core
  (router ตอนว่าง 8–15%) ส่วนใหญ่มาจาก timer heartbeat/tick/dispatch ทุกวินาที จากสร้างสายถึง offer 29 ms
  และจากวางสายถึง `interaction.managed_terminal` ประมาณ 90 ms ถ้าจำนวน tenant เพิ่มมากควรวัด CPU ซ้ำ
- heartbeat เขียนทุกวินาทีต่อทุก tenant ที่ ACTIVE (รวม tenant ที่ไม่มีคิว managed) เหมาะกับจำนวน tenant ของ Solo/dev
- Node 20 ในเครื่อง dev รัน `dist` ของ telephony ไม่ได้ (`ERR_REQUIRE_ESM` จาก `apps/delivery`) ให้ใช้ `pnpm --filter @d-contact/telephony dev`
- ทดสอบบน Solo UAT แล้ว (27 พ.ย. 2569, release `10151dec6f08`): เบอร์ 021000004 (trunk `lan-sim-app`) เข้าคิว Managed Line ของ `demo`
  SIPp เป็นลูกค้า และ agent1100 รับผ่าน Workspace จริง: ลูกค้าวางหลังคุย 46 วินาที ได้ `CALLER_HANGUP`
  ส่วน Agent วางจาก Workspace หลังคุย 98 วินาที ได้ `AGENT_HANGUP` log ของ telephony/router ไม่มี error
  กรณีที่ runtime ล้ม, เบอร์ปิดอยู่ และ restart ระหว่างสาย ยังไม่ได้จำลองบน Solo (มี unit/integration ครอบไว้)
