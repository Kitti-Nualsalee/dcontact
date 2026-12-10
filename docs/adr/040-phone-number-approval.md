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
