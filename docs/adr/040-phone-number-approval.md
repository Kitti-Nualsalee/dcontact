# ADR 040: Phone อนุมัติปลายทางจากหมายเลข โดยยังบังคับ hard restriction ของ Contact Governance

- สถานะ: Accepted — owner ยืนยันข้อ 1–3 ตามที่แนะนำ 9 ธันวาคม 2569
- แก้บางส่วนของ [ADR-027](027-contact-governance.md) ข้อ 2: เพิ่มคำขอตัดสินแบบหมายเลขสำหรับช่องทาง Phone เท่านั้น งานลูกค้าอื่นยังใช้ Contact/CIF เป็นหน่วยตัดสิน
- ใช้ร่วมกับ [ADR-038](038-single-voice-stack-tenant-trunks.md) (trunk และ Caller ID ต่อ tenant) และ [ADR-039](039-dphone-device-hub.md) (เครื่องเสียงของผู้ใช้)
- issue: [#1112](https://github.com/Kitti-Nualsalee/dcontact/issues/1112)

## บริบท

Phone (#1112) ให้พนักงานกดหมายเลขบ้านหรือมือถือโดยตรงจาก Workspace โดยไม่ต้องค้นหรือผูก Cus360 ปัญหาคือเส้นทางอนุมัติวันนี้ไม่รองรับหมายเลขเปล่า:

- ADR-027 ข้อ 2 ให้ Contact/CIF เป็นหน่วยตัดสิน คำขอต้องมี `contactId` และ identity
- `evaluateContactPolicy` (`apps/contact-governance/src/contact-policy.ts`) ตอบ `REVIEW IDENTITY_NOT_FOUND` เมื่อไม่พบ identity จึงโทรเบอร์ที่พิมพ์เองไม่ได้เลย
- ถ้าปล่อยให้ Phone ข้าม Governance เมื่อไม่พบลูกค้า พนักงานจะโทรลูกค้าที่ขอ DNC ได้เพียงพิมพ์เบอร์เอง ซึ่งแบบ Phone ห้ามไว้ชัดเจน
- `outboundNumberDecision` (`packages/shared/src/outbound-voice.ts`, #1129) กันประเทศที่ tenant ไม่เปิดและเครือข่าย premium/satellite แล้ว แต่ไม่รู้เรื่อง DNC หรือ objection

Hard restriction เก็บใน `cg_restrictions` ผูกกับ `contact_id` หรือ `identity_id` และ `contact_identities` มี unique `(tenant_id, type, value)` จึงหาจากหมายเลขได้ภายใน tenant โดยไม่ต้องให้ผู้ใช้เลือกลูกค้า

## การตัดสินใจ (เสนอ)

### 1. Phone เป็น purpose ของตัวเอง ไม่ใช่งานลูกค้า

สาย Phone ใช้ purpose `PHONE_DIRECT` และ channel `VOICE` ไม่สร้าง Interaction, reservation ของงานลูกค้า, attempt quota หรือ touch ของ campaign จึงไม่ผ่านด่าน consent/purpose, channel preference, module rule และ frequency ของ ADR-027 ด่านที่เหลือมีเฉพาะด้านล่าง

### 2. คำขอตัดสินแบบหมายเลข

Contact Governance เพิ่ม `authorizePhoneNumber(tenantId, actor, normalizedNumber, clientRequestId)` ใช้ได้จาก service ของ Phone เท่านั้น (trusted service context; tenant และ actor มาจาก token ไม่ใช่จาก body) ลำดับด่าน:

1. **รูปแบบและประเทศ** — `outboundNumberDecision` กับ `allowed_country_codes` ของ tenant ไม่ผ่านตอบ `BLOCK` `INVALID_NUMBER`, `COUNTRY_NOT_ALLOWED` หรือ `BLOCKED_NETWORK`
2. **resolve หมายเลข** — normalize เป็น E.164 ด้วยตัว normalize เดียวกับ Customer 360 (`normalizeC360Phone`, เบอร์ `0…` อ่านเป็น TH, เลขศูนย์หลังรหัสประเทศเช่น `+660…` ถูกตัด, เบอร์ที่ libphonenumber ไม่รับตอบ `INVALID_NUMBER`) แล้วหา `contact_identities` ชนิดโทรศัพท์ (รูปแบบ E.164, ไม่มี `+` และ `0…`) และ `c360_contact_points` ที่ `normalized_value` ตรงกัน ใน tenant เดียวกันภายใต้ RLS อาจได้ 0, 1 หรือหลาย contact
3. **hard restriction** — ถ้า tenant มี restriction ที่ไม่ผูก contact/identity (มีผลทั้ง tenant เหมือน `authorizeAndReserve`) หรือ contact หรือ identity ใดที่ resolve ได้มี `cg_restrictions` ชนิด `DNC`, `OBJECTION` หรือ `REGULATORY` ที่ยังมีผลกับ channel `VOICE` ทุก purpose ตอบ `BLOCK` พร้อม reason code ของ restriction นั้น `overridable` ไม่มีผลกับ Phone (ไม่มีขั้น maker-checker ใน Phone)
4. **ผ่าน** — ตอบ `ALLOW` ทั้งกรณีพบลูกค้าที่ไม่มีข้อจำกัดและกรณีไม่พบเลย (`NUMBER_NOT_RESOLVED` ใน trace) ไม่มี `REVIEW` และไม่มี `DEFER`

การไม่พบลูกค้าหรือการที่เบอร์อยู่ในสมุดรายชื่อพนักงานไม่ใช่เหตุให้ข้ามด่าน 1–3 เบอร์จากสมุดรายชื่อก็ผ่านด่านเดียวกัน

### 3. บันทึกและความเป็นส่วนตัว

- ทุกคำตัดสินเขียน `cg_decision_log` (เบอร์ที่รูปแบบผิดตั้งแต่ API ไม่นับเป็นคำตัดสินและไม่เขียน log ตอบหลังตรวจสิทธิ์แล้ว) ด้วย purpose `PHONE_DIRECT`, decision, reason code, `policyVersion` และ trace เก็บหมายเลขเป็น HMAC ต่อ tenant ใน `input_hash` ไม่เก็บเลขดิบ ผูก `identity_id` เมื่อ resolve ได้ identity เดียว
- คำตัดสินของ Phone (`source = 'PHONE'`) ไม่เข้า projection ของ CG5 (dashboard และ anomaly ของการติดต่อลูกค้า) แต่ยังอยู่ใน export เพื่อ audit
- ผลตอบกลับไปยังผู้ใช้บอกเฉพาะเหตุระดับ "ปลายทางนี้ถูกจำกัด" ไม่บอกว่าเป็นลูกค้าคนไหนหรือชนิดข้อจำกัด เพื่อไม่ให้ Phone ใช้ค้นหาว่าเบอร์ใดเป็นลูกค้า
- `clientRequestId` เป็น idempotency key: คำขอซ้ำได้ผลและ call ID เดิม

### 4. ผูกกับคำสั่งโทร

API เขียนคำขอโทรลง `phone_calls` หลังได้ `ALLOW` เท่านั้น หนึ่งแถวต่อ decision (`decision_id` unique) Telephony claim แถวครั้งเดียวและ commit ก่อน originate Telephony ตรวจ `outboundNumberDecision` ซ้ำก่อน originate (เหมือน #1129) และปฏิเสธคำสั่ง Phone ที่ไม่มี `decisionId` ที่ยังไม่หมดอายุ (เสนอ 60 วินาที) หมายเลขหรือ SIP URI จาก client ไม่กำหนด trunk หรือ Caller ID การปฏิเสธ Agent direct outbound เดิม (#1110) คงไว้

- `phone_calls` เก็บเบอร์ (E.164) ไว้เป็นประวัติ Phone ของผู้ใช้ตามข้อยุติข้อ 3 (180 วัน) อ่านได้ภายใต้ RLS ของ tenant งานลบตามอายุมาพร้อมประวัติในขั้นที่ 2 ส่วน `cg_decision_logs` ยังเก็บเฉพาะ HMAC
- อายุ 60 วินาทีของ decision วัดด้วยนาฬิกาฐานข้อมูลตอน Telephony claim คำขอ ไม่ใช่ตอนปลายทางรับสาย (ปลายทางถูกโทรหลังเครื่องผู้ใช้รับสาย อาจช้าได้อีกถึง 30 วินาที)
- สถานะ: `PENDING` → `DIALING` → `ANSWERED` (ปลายทางรับ) → `ENDED` หรือ `FAILED` พร้อมเหตุ เช่น `ORIGINATE_NO_ANSWER`, `ORIGINATE_UNCONFIRMED` (ส่งคำสั่งแล้วไม่ได้คำตอบ อาจโทรออกไปแล้ว ไม่ลองซ้ำ), `CANCELLED` (ผู้ใช้วางก่อน Telephony โทร), `NO_RESULT` (ขาสายหายโดยไม่มี event)
- ขั้นที่ 2: Telephony บันทึกผลจาก event ของสองขา (เครื่องผู้ใช้รับ, ปลายทางรับ, จบสายพร้อม hangup cause และผู้วาง `USER`/`REMOTE`/`SYSTEM`) ทุกการเขียนมีเงื่อนไขสถานะ event ที่มาช้าจึงไม่ย้อนสถานะ ผู้ใช้วางสายผ่าน API (`hangup_requested_at`) แล้วโหนดที่โทรเป็นผู้ `uuid_kill` ขาของตัวเอง ปิดไมค์ส่งผ่าน Device Hub ด้วย `phoneCallId` ประวัติลบเมื่อครบ 180 วันโดย Telephony ทุกชั่วโมง

### 5. สิทธิ์และการเปิดใช้

- สิทธิ์ใหม่ `phone.use` แยกจาก role `agent` ผู้ใช้ไม่มีสิทธิ์ Agent ใช้ Phone ได้
- Phone ใช้ได้เมื่อ tenant มี `tenant_outbound_voice_settings.enabled` และ entitlement `module_phone` (รูปแบบเดียวกับ `module_collab`) ตั้งโดย platform operator ตาม ADR-038
- rate limit 10 คำขอต่อนาทีต่อผู้ใช้ (รอบแรกนับใน process; ต้องย้ายไป limiter ร่วมบน Redis ก่อนเปิด `module_phone` ให้ tenant จริง เพราะคำตอบ "ปลายทางถูกจำกัด" บอกได้ว่าเบอร์มีข้อจำกัด rate limit จึงเป็นด่านกันการไล่เบอร์) และสายพร้อมกันหนึ่งสายต่อผู้ใช้ จำนวนสายพร้อมกันต่อ tenant ใช้ค่าของ trunk

## ผลที่ตามมา

- ด้านดี: พิมพ์เบอร์แล้วโทรได้โดยไม่มีขั้น Cus360 แต่ลูกค้าที่ขอ DNC ยังได้รับการคุ้มครองทุกทาง (ค้นจากลูกค้า, พิมพ์เอง, สมุดรายชื่อ, โทรกลับจากประวัติ)
- ด้านเสีย: DNC ที่ยังไม่ได้นำเข้าเป็น identity ใน D-Contact (เช่น DNC registry ภายนอก) ไม่ถูกตรวจ ถ้าต้องใช้ registry ภายนอกต้องเพิ่มด่านที่ 3 ภายหลัง
- เบอร์ที่ normalize ต่างกัน (มี/ไม่มีรหัสประเทศ) ต้องพึ่ง `normalized_value` ของ contact point; identity เก่าที่เก็บพร้อมตัวคั่น (เช่น `081-234-5678`) และยังไม่มี contact point แบบ ACTIVE จะหลุด ก่อนเปิด `module_phone` ต่อ tenant ต้องนับ identity ชนิด PHONE ที่ไม่อยู่ในสามรูปแบบและแก้ให้เป็นศูนย์
- Governance ต้องรับภาระอ่านเพิ่มหนึ่ง query ต่อการโทร Phone ไม่มี reservation หรือ attempt

## ทางเลือกที่ไม่เลือก

- **ให้ Phone ข้าม Governance ทั้งหมด** — เปิดช่องให้โทรหาผู้ที่ขอ DNC ได้ ขัดกับแบบ Phone
- **บังคับเลือกหรือสร้าง Contact ก่อนโทร** — ขัดกับเป้าหมาย Phone ที่ไม่ผูก Cus360 และสร้างข้อมูลลูกค้าเทียมจากเบอร์พนักงาน
- **ใช้ `evaluateContactPolicy` เดิมแล้วถือ `IDENTITY_NOT_FOUND` เป็น ALLOW** — กระทบงานลูกค้าเดิมที่ต้องการ REVIEW และปนด่าน consent/frequency ที่ไม่ใช้กับ Phone

## ข้อยุติ owner (9 ธันวาคม 2569)

1. ด่านของ Phone มีแค่รูปแบบ/ประเทศ + hard restriction (`DNC`, `OBJECTION`, `REGULATORY`) ไม่ใช้ quiet hours, consent และ frequency
2. สิทธิ์ `phone.use` แยกจาก Agent เปิดต่อ tenant ด้วย entitlement + ค่าโทรออกของ #1129 pilot บน trunk จำลองของ Solo
3. สายลูกค้าได้สิทธิ์ใช้เสียงก่อน และเก็บประวัติ Phone 180 วัน

## ผู้ใช้ที่ไม่ใช่ Agent และเครื่องที่ดังแม้ไม่ได้เปิด Workspace (10 ธันวาคม 2569, owner เลือก ข)

ข้อ 5 บอกว่าผู้ใช้ที่ไม่มีสิทธิ์ Agent ใช้ Phone ได้ แต่ตอนนี้ยังทำไม่ได้ เพราะทุกทางที่ให้เสียงผูกกับ Agent:

- work-session lease หนึ่งอันต่อ Agent (ADR-026 ข้อ 2) และ endpoint `/api/v1/workspace-session` ต้องมี role `agent`
- SIP credential (`agent_sip_credentials`) ผูกกับ lease และ FreeSWITCH directory ตอบเฉพาะผู้ใช้ role `AGENT` ที่ lease ยังไม่หมด
- Device Hub (ADR-039) รับเฉพาะ role `agent` ส่วน D-Phone ลงชื่อด้วยบัญชี Agent
- Workspace เปิดหน้า Agent เป็นค่าเริ่มต้น ผู้ใช้ที่ไม่ใช่ Agent มีแต่หน้าแชต (`#chat`) และหน้า Supervisor

ผลทดลองบน Solo ขั้นที่ 3 ยืนยันอีกข้อ: Agent ที่ปิด Workspace มี lease หมด D-Phone ถูกปล่อย และสายเข้าเบอร์ Phone ได้ `SUBSCRIBER_ABSENT` ทันที (บันทึกเป็นไม่ได้รับ) เบอร์ Phone จึงดังเฉพาะตอนเปิด Workspace

### ตัวเลือก

- **ก. Phone ใช้ lease เดิม ขยายให้ `phone.use`** — ผู้ใช้ที่ไม่ใช่ Agent เปิด Workspace แบบ Phone (`#phone` แบบเดียวกับ `#chat`) ถือ lease, เลือก D-Phone และได้ credential แบบเดียวกับ Agent; lease ยังหนึ่งอันต่อผู้ใช้ แต่ผู้ไม่มี role `agent` เรียก availability ไม่ได้จึงไม่เคยได้งานลูกค้า แก้ ADR-026 ข้อ 2 และ ADR-039 ให้ครอบ "ผู้ใช้ที่มี `agent` หรือ `phone.use`" งานน้อยที่สุด แต่เบอร์ Phone ยังดังเฉพาะตอนเปิด Workspace
- **ข. เครื่อง Phone มี credential ของตัวเอง ไม่ผูก lease** — D-Phone ที่ลงชื่อด้วยผู้ใช้ `phone.use` ได้ credential ต่อเครื่อง (ตารางใหม่ อายุสั้นและต่ออายุด้วย heartbeat ของ Hub) ลงทะเบียนตลอดที่แอปเปิด แม้ไม่ได้เปิด Workspace directory ตอบจากสองแหล่ง ใช้ได้ทั้ง Agent และผู้ใช้อื่น ทำให้เบอร์ Phone ทำงานเหมือนโทรศัพท์ตั้งโต๊ะ ส่วนงานลูกค้ายังต้องมี lease ตาม ADR-026 งานมากกว่า ก และเพิ่มชนิด credential ที่ต้องตรวจความปลอดภัย (เพิกถอนเมื่อปิดบัญชีหรือถอน `phone.use`, ไม่ให้ใช้รับงานลูกค้า)
- **ค. คงเดิม** — Phone ใช้ได้เฉพาะ Agent และดังเฉพาะตอนเปิด Workspace ตัดคำว่า "ผู้ใช้ไม่มีสิทธิ์ Agent ใช้ Phone ได้" ออกจากข้อ 5

### ข้อแนะนำ

ข. เพราะเป้าหมายของ Phone คือโทรศัพท์ของพนักงาน ซึ่งต้องดังแม้ไม่ได้เปิดหน้าจองาน และตอบได้ทั้งผู้ใช้ที่ไม่ใช่ Agent และ Agent ที่ปิด Workspace ในทางเดียว งานลูกค้ายังมาก่อนตามข้อยุติข้อ 3 ด้วยล็อก `lockPhoneVoiceState` เดิม และเครื่องที่ใช้ credential แบบ Phone ไม่ถูกเรียกสายลูกค้า เพราะ Router ใช้เฉพาะเครื่องที่ผูกกับ lease

### ข้อยุติ owner และสิ่งที่ทำ (10 ธันวาคม 2569)

owner เลือก ข รายละเอียดที่ทำ:

- **สาย Phone ต่อเครื่อง**: D-Phone ของผู้ใช้ที่มี `phone.use` ใน tenant ที่มี `module_phone` ได้ SIP identity ของตัวเองชื่อ `p` + device id (ตาราง `phone_line_credentials`) ไม่ใช่ extension
  - extension ยังเป็น identity ของงานลูกค้าที่ผูก lease ตาม E1.10 เครื่องที่อยู่บนสาย Phone จึงไม่ถูกเรียกสายลูกค้า
  - รหัสผ่านใหม่ทุกครั้งที่ขอ directory ยอมรับเฉพาะตอนเครื่องต่อ Device Hub อยู่ (เห็นภายใน 60 วินาที) ไม่ถูกเพิกถอน และไม่ได้แนบ lease
  - ปิดบัญชี ถอน `module_phone` หรือเพิกถอนเครื่อง แล้วสายหยุดดัง ถอน `phone.use` แล้วสาย Phone จบตอน token ถูกต่ออายุ: ผู้ใช้ที่ไม่ใช่ Agent ถูกปิด socket ส่วน Agent ยังใช้เครื่องรับงานลูกค้าต่อ (เครื่องต่อ Hub ใหม่และไม่ได้สาย Phone)
- **การเรียกเครื่อง**: Telephony เรียก `user/phone-<extension>` ปลายทางเดียว
  - `phone-<extension>` เป็น entry ใน directory สำหรับโทรหาอย่างเดียว ลงทะเบียนเป็นชื่อนี้ไม่ได้ dial string ของมันแยกชั้นเดียวไปที่ registration ของ lease (ถ้ามี) และทุกเครื่องบนสาย Phone พร้อมกัน
  - ต้องเป็นปลายทางเดียว เพราะ FreeSWITCH เรียกเฉพาะ element แรกของ fork ที่ซ้อนอยู่ใน fork อีกชั้น
  - originate ห้ามตั้ง `origination_uuid` เพราะ uuid เดียวทำให้ fork ดังแค่เครื่องแรก (พบตอนทดลองบน Solo) ขาเครื่องจึงได้ uuid ที่ FreeSWITCH เลือก `device_leg_uuid` เป็นแค่ค่าตั้งต้น และการหยุดเครื่องที่ยังดังใช้ `hupall` ตาม `dcontact_phone_call_id`
  - ใช้ telephony node เดียวต่อ tenant: directory ดูเฉพาะ credential ของ node ที่ถาม และ node ที่ถูกเอาออกจาก config ทำให้เครื่องได้ node ใหม่เมื่อขอครั้งถัดไป
- **เครื่องบนสาย Phone โทรออกเองไม่ได้**: context `dcontact-phone-line` ไม่มีใน dialplan การโทรออกของ Phone ยังเริ่มจาก server ตามข้อ 4
- **Device Hub**: รับผู้ใช้ที่มี `agent` หรือ `phone.use` ส่วน `welcome.phoneLine` (protocol 1.2) บอกเครื่องว่าเมื่อไม่ได้แนบ lease ให้ขอ credential และลงทะเบียนสาย Phone
  - แนบ lease แล้วเครื่องสลับไปใช้ identity ของ lease และสลับกลับเมื่อปล่อย lease
  - เครื่อง protocol 1.1 ไม่รู้จัก field นี้ จึงยังไม่ลงทะเบียนเหมือนเดิม
- **ผู้ใช้ที่ไม่ใช่ Agent โทรออกจากหน้า Phone ได้**: เงื่อนไขเหลือแค่ต้องมี extension

ทำเพิ่มหลังข้อยุตินี้ (11 ธันวาคม 2569):

- ปิดไมค์จากหน้า Phone ได้โดยไม่ต้องมี lease (#1166)
- แอปมือถือแสดงหน้าสายเข้าบนหน้าล็อกเมื่อ push ปลุก (#1163)
- ผู้ใช้ที่ไม่ใช่ Agent เพิกถอน D-Phone ของตัวเองจากหน้าโทรศัพท์ใน Workspace ได้ และ Admin ทำแทนได้จากหน้าบุคลากร (17 ธันวาคม 2569)

## ผู้ใช้ประเภทพนักงาน (#1164, owner ยืนยัน 12 ธันวาคม 2569)

ทดลองบน Solo พบว่าผู้ใช้ที่มีแค่เบอร์ Phone ยังไม่มีในโมเดลข้อมูล: `users.role` มีแค่ `AGENT`, `SUPERVISOR`, `ADMIN` และ realm role `supervisor`/`admin` มี `agent` อยู่ในตัว ผู้ใช้ทดลองจึงได้ `agent` เสมอ ส่วน D-Phone รู้ว่าไม่มีงานลูกค้าจาก 404 `AGENT_NOT_FOUND` ซึ่งเป็นการอนุมานจาก error

owner ยืนยันตามข้อแนะนำ:

1. **ประเภทผู้ใช้ `EMPLOYEE`**: เพิ่มค่าใน `users.role` สำหรับพนักงานที่ใช้ Phone อย่างเดียว ไม่นับเป็น Agent ในคิว รายงาน หรือ WFM เพราะทุกที่เลือกเฉพาะ `role = 'AGENT'` อยู่แล้ว
2. **Keycloak**: realm role `employee` เป็น composite ของ `phone.use` เท่านั้น ไม่มี `agent` extension tenant-people ใช้ `employee` เหมือน role อื่นของ tenant (เชิญ ตรวจ identity ปิดและเปิดบัญชี) และตรวจว่า composite ของ `employee` ไม่มี role อื่น
3. **หน้าที่ต้องรู้จัก**:
   - People เชิญพนักงานได้ (People ยังไม่มีการเปลี่ยน role ของผู้ใช้เดิม) ต้องมี extension จาก pool เหมือน Agent แต่ไม่นับในจำนวน Agent เพราะโทรออกจากหน้า Phone ใช้ extension และเชิญได้เฉพาะ tenant ที่มี `module_phone`
   - Workspace ให้พนักงานเข้าได้เฉพาะหน้า Phone
   - Device Hub รับ `phone.use` อยู่แล้ว
   - รายงานและคิวไม่เปลี่ยน
4. **D-Phone อ่านสิทธิ์จาก endpoint**: `GET /api/v1/me/capabilities` ตอบ `{ customerWork, phone }` จาก role ใน token และ entitlement ของ tenant D-Phone ใช้ค่านี้แทน 404 `AGENT_NOT_FOUND` และยังรองรับ server เก่าที่ไม่มี endpoint นี้ (404 ของ route) ด้วยทางเดิม

พนักงานไม่ใช้แชตภายในทีม: Workspace แบบ Phone อย่างเดียวไม่เปิดแผงแชต และ API แชตไม่รับผู้ใช้ `EMPLOYEE`

ลำดับ deploy (ผิดลำดับแล้ว People ของ tenant ตอบ 503 ทั้งหมด เพราะ extension ปิดแบบ fail closed):

1. Keycloak image ที่มี extension ใหม่
2. realm role `employee` (composite ของ `phone.use`) realm ที่มีอยู่แล้วต้องสร้างเอง เพราะ realm JSON ใช้เฉพาะตอน import ใหม่
3. migration `20261217090000_people_employee_role`
4. รัน onboarding ของ tenant เพื่อเพิ่ม EMPLOYEE ใน `dc_allowed_roles`
5. API, Console, Workspace และ D-Phone


### ปิดบัญชีผู้ใช้ที่มีสาย Phone (#1176)

สาย Phone ต่อเครื่องไม่ผูก lease จึงไม่ถูกตัดไปพร้อม `agent_sip_credentials` ตอนปิดบัญชี worker ของ People จึงทำเพิ่มทุกรอบที่ประมวลผลการปิดบัญชี:

- `dc_people_disable_phone_lines` เพิกถอน `phone_line_credentials` ของผู้ใช้ (UPDATE `revoked_at` ไม่ลบ) แล้วคืนรายการเครื่อง ทำเฉพาะเมื่อการปิดบัญชียังเปิดอยู่และผู้ใช้ยังถูกปิด (อ่านแถวผู้ใช้ FOR SHARE กันชนกับการคืนสถานะ)
- ทำหลังได้ผลจาก Keycloak และไม่ทำเมื่อผลเป็น `REJECTED_NO_EFFECT` (เช่น Admin คนสุดท้าย) ผู้ใช้จึงไม่เสียสายที่คุยอยู่
- ส่งคำสั่ง `phone.line.revoke` ต่อเครื่องไป Telephony: `flush_inbound_reg` ของเครื่องนั้น และถ้าผู้ใช้มี extension ก็ `hupall` เฉพาะ leg ที่มี `dcontact_phone_target=<extension>@<sip domain>` ซึ่ง Telephony ใส่ให้ทุก leg ของ fork สาย Phone (ทั้งที่กำลังดังและที่รับแล้ว) ไม่ใช้ตัวแปรภายในของ FreeSWITCH
- ส่งซ้ำได้ทุกรอบ (idempotent) ถ้าส่งไม่สำเร็จ รอบถัดไปจะส่งอีก ความผิดพลาดของขั้นนี้ไม่ขวางผลการปิดบัญชี

ลำดับ deploy: migration และ Telephony ก่อน API (Telephony รุ่นเก่าไม่รู้จักคำสั่งนี้และไม่ทำอะไร ปิดบัญชียังสำเร็จ แต่สายที่คุยอยู่จะไม่ถูกตัด) สายที่เริ่มก่อน Telephony รุ่นใหม่ไม่มี `dcontact_phone_target` จึงไม่ถูกตัด
