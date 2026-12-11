# แบบโทรศัพท์ทั่วไปใน D-Contact Workspace

สถานะ owner ยืนยันประเด็น 1–3 ตามที่แนะนำ 9 ธันวาคม 2569 ([ADR-040](../adr/040-phone-number-approval.md)) · ร่าง 2 ธันวาคม 2569

[เปิดต้นแบบหน้าโทรศัพท์](../../mockups/proposals/internal-team-chat.html#phone) · [แบบแชตและสมุดรายชื่อ](internal-team-chat.md) · [GitHub #1112](https://github.com/Kitti-Nualsalee/dcontact/issues/1112)

ภาพตัวอย่างหน้าโทรศัพท์ [1440px](../../mockups/proposals/internal-team-chat-screens/internal-team-phone-1440.png) และ [1280px](../../mockups/proposals/internal-team-chat-screens/internal-team-phone-1280.png)

## หน้าจอและการโทร

- **โทรศัพท์** เป็นพื้นที่บน rail แยกจาก **แชต** และ **งานลูกค้า** ใน Workspace เปิดแล้วเห็นสมุดรายชื่อพนักงานทางซ้าย แป้นกดและช่องกรอกเบอร์ตรงกลาง และประวัติสายของฉันทางขวา
- พิมพ์ วาง หรือใช้แป้นกดกรอกเบอร์บ้านหรือมือถือของลูกค้าหรือพนักงาน รองรับเบอร์ในประเทศและรูปแบบสากลตามสิทธิ์ของ tenant สามารถกดโทรจากหมายเลขโดยตรง แม้ไม่มีชื่อหรือรายการลูกค้าให้เลือก
- เลือกพนักงานจากสมุดรายชื่อหรือปุ่ม **โทร** ในแชตเพื่อเติมเบอร์ที่องค์กรกำหนด เลือกจากประวัติเพื่อเติมเบอร์เดิม ทุกทางแสดงปลายทางก่อนกด **โทรออก** ชื่อในหน้าจอมาจากสมุดรายชื่อพนักงานเมื่อมีข้อมูล ส่วนเบอร์ทั่วไปแสดงหมายเลข
- สายเข้า Phone แสดงหมายเลขหรือชื่อจากสมุดรายชื่อ พร้อม **รับสาย** และ **ปฏิเสธ** ระหว่างคุยมีเวลา ปิด/เปิดไมค์ และวางสาย สลับพื้นที่แล้วแสดงแถบย่อพร้อมปุ่มควบคุม
- ประวัติแสดงเฉพาะสายของผู้ใช้ เช่น โทรออก รับสาย ไม่ได้รับสาย หรือสายไม่สำเร็จ พร้อมวันและเวลา การโทรกลับใช้สิทธิ์และนโยบายปัจจุบันทุกครั้ง
- แสดงเหตุและทางแก้เมื่อเลขผิดรูปแบบ เส้นทางโทรไม่พร้อม นโยบายจำกัดปลายทาง ไมค์ไม่ได้รับอนุญาต ปลายทางไม่ว่าง หรือหลุดเชื่อมต่อ หากประวัติโหลดล้มให้ลองใหม่เฉพาะส่วน แป้นกดและปุ่มควบคุมต้องใช้คีย์บอร์ดได้ มีข้อความ TH/EN ใน catalog

## ขอบเขตผลิตภัณฑ์และข้อมูล

Phone ใช้หมายเลขเป็นปลายทาง รองรับเบอร์ของลูกค้าและพนักงาน คำขอโทรและประวัติ Phone ใช้สิทธิ์ของบัญชี หมายเลข และสถานะสาย ผู้ใช้กดโทรโดยไม่ต้องค้นหรือสร้าง customer record, contact point หรือระบุ Cus360 ID ตัว UI และข้อมูลสาย Phone ไม่มีการผูกกับ Cus360 หรือการบันทึกประวัติการติดต่อลูกค้า

สมุดรายชื่อร่วมกับแชตใช้บัญชีพนักงานใน tenant เดียวกันและหมายเลขงานที่ได้รับอนุญาตให้เผยแพร่ ผู้ใช้ที่มีสิทธิ์ Phone ใช้ได้แม้ไม่มีสิทธิ์ Agent การเลือกหมายเลขจากสมุดรายชื่อต้อง resolve จาก tenant ที่ server ยืนยัน การโทรเข้า Phone ใช้ DID ที่จัดสรรสำหรับ Phone และชี้ไปยังผู้ใช้หรือ endpoint ที่ได้รับมอบหมายใน tenant ตาม config

| Phone                                    | Contact Center                                             |
| ---------------------------------------- | ---------------------------------------------------------- |
| เริ่มจากแป้นกด สมุดรายชื่อ หรือประวัติ   | เริ่มจากคิว ข้อเสนอเข้า หรือ flow โทรออกของ Contact Center |
| ใช้สาย โทรเข้าออก และประวัติของ Phone    | ใช้ lifecycle ของ interaction และประวัติการติดต่อลูกค้า    |
| ใช้สิทธิ์ Phone และ Caller ID ของ tenant | ใช้สิทธิ์งานลูกค้าและ work-session lease                   |

สาย Phone ไม่สร้าง customer interaction, queue activity, wrap-up, customer recording หรือรายการในรายงาน AHT/SLA ข้อมูลประวัติและหมายเลขโทรศัพท์อ่านได้เฉพาะตามสิทธิ์ของ tenant และเจ้าของประวัติ เสนอเก็บประวัติ 180 วันใน pilot และไม่ใส่เบอร์ไว้ใน URL

## เส้นทางโทรและข้อกำหนดก่อนเปิดจริง

1. Phone ส่งหมายเลขและ client request ID ให้ server ตรวจสิทธิ์โทร รูปแบบและประเทศปลายทาง rate/concurrency limit ของผู้ใช้และ tenant แล้วเลือก Caller ID และ trunk ที่ tenant มีสิทธิ์ใช้ รองรับหมายเลขโทรศัพท์ผ่าน Kamailio และ FreeSWITCH ตาม [ADR-038](../adr/038-single-voice-stack-tenant-trunks.md)
2. ออกคำสั่งโทรจากฝั่ง server หลังผ่านการอนุมัติ ผูกคำสั่งกับ call ID และบริบท Phone เพื่อแยกเหตุการณ์จาก Contact Center หมายเลขหรือ SIP URI ที่ client ส่งไม่กำหนด trunk และการส่งคำขอซ้ำหลัง timeout ต้องได้สายเดิมหรือผลเดิม คงการปฏิเสธ Agent direct outbound เดิม [#1110](https://github.com/Kitti-Nualsalee/dcontact/pull/1110)
3. **นโยบายปลายทางลูกค้า** — [ADR-027](../adr/027-contact-governance.md) ยังมีผลกับสายที่อยู่ใต้นโยบายการติดต่อ เส้นทาง click-to-call ปัจจุบันใช้ Contact/Identity ในขั้นอนุมัติ จึงต้องออกแบบและยืนยันสัญญาอนุมัติจากหมายเลขสำหรับ Phone ก่อนเปิด PSTN โดยเฉพาะเบอร์ที่พิมพ์เองและไม่มีใน Cus360 สัญญานี้ต้องรักษา hard restriction ตามนโยบายที่ใช้ ห้ามใช้การไม่พบข้อมูลลูกค้าหรือการเลือกเบอร์จากสมุดพนักงานเป็นเหตุให้ข้ามการตรวจ เมื่อสายที่อยู่ใต้นโยบายยังอนุมัติไม่ได้ ให้แสดงเหตุใน Phone และหยุดก่อนส่งคำสั่งไป trunk
4. สายเข้า Phone ใช้เส้นทาง DID ของ Phone แยกจาก DID คิวลูกค้า ผูกกับ tenant ที่ขอบ SIP ก่อนส่งไปยังผู้รับ บันทึกผลในประวัติ Phone เท่านั้น

### ใช้งานร่วมกับสายงานลูกค้า

ให้สายงานลูกค้ามีสิทธิ์ใช้เสียงก่อน สำหรับผู้ใช้ที่รับงานลูกค้าได้ เสนอให้เริ่มหรือรับสาย Phone เมื่ออยู่สถานะไม่พร้อมรับงานลูกค้าและไม่มี offer สาย หรือ wrap-up ค้าง หากกำลังอยู่ในสาย Phone ให้จบสายก่อนกดพร้อมรับงานลูกค้า ให้ server ตรวจการแย่งสิทธิ์ใช้เสียงข้ามแท็บและอุปกรณ์ สลับ rail แล้ว call controller และร่างงานยังอยู่ ผู้ใช้ Phone อย่างเดียวไม่มีเงื่อนไขสถานะรับงานลูกค้า อิง lifecycle เดิมตาม [ADR-026](../adr/026-frontend-app-split.md) และ [ADR-039](../adr/039-dphone-device-hub.md)

## ลำดับพัฒนา Phone app

แผนส่งมอบ #1112 · 3 ธันวาคม 2569

1. **พิสูจน์เส้นทางโทรออก** — ระบุสิทธิ์ Phone และสัญญาอนุมัติปลายทางจากหมายเลขตาม ADR-027/038 ทดลองบน trunk จำลองใน dev ด้วยเบอร์ที่ไม่มี Cus360 ID และเบอร์ที่ถูกจำกัด ตรวจว่าฝั่ง voice รับคำสั่งได้เฉพาะกรณีที่ได้รับอนุมัติ ส่งคำขอซ้ำแล้วเกิดสายเดียว
2. **โทรออกและเปิดประวัติ** — เพิ่ม Phone แยกบน rail พร้อมแป้นกด คำสั่งเริ่ม/วางสาย ปิดไมค์ และประวัติส่วนตัว บันทึกผลจริงจาก voice gateway ทดลองโทรบ้านหรือมือถือจำลอง คุยสองทาง วางสาย แล้วโทรกลับจากรายการเดิมได้
3. **รับสายและสลับพื้นที่** — route DID ของ Phone ไปยังผู้รับใน tenant ให้รับ ปฏิเสธ หรือเห็นสายที่ไม่ได้รับ ทดสอบกับสาย Contact Center ที่กำลังทำงานและสองแท็บ ตรวจว่าเสียงถูกถือโดยผู้ใช้ที่มีสิทธิ์ และไม่มี interaction, wrap-up หรือประวัติใน Cus360
4. **สมุดรายชื่อและส่งมอบ** — ใช้ข้อมูลพนักงานจาก Tenant People ร่วมกับ Chat ทำปุ่มส่งผู้รับจาก Chat เมื่อทั้งสองโมดูลเปิดใช้ ตรวจสิทธิ์ประวัติ, DID, Caller ID และ trunk ข้าม tenant ทำ browser happy path และทดสอบเสียงจริงสองปลายทางใน dev ก่อนส่ง PR ของ Phone

**การจัดคิวงาน** เริ่มออกแบบสัญญาโทรและทดสอบ voice boundary ในส่วน telephony ได้ระหว่างที่ #1111 ทำ Chat เมื่อถึงงาน Workspace, API ส่วนกลาง, Prisma migration หรือ dev stack ชุดเดียว ให้ Lead จัดเข้าทีละงาน เริ่มพัฒนาแป้นกดและประวัติด้วยข้อมูลจำลองได้ระหว่างรอข้อยุติเรื่องอนุมัติหมายเลข โดยเก็บหลักฐานการโทรจริงแยกจากผลทดสอบหน้าจอ

ก่อนส่ง PR เข้า main ให้ `code-reviewer` ตรวจสิทธิ์ tenant, สัญญาอนุมัติหมายเลขและ voice boundary และให้ `ui-reviewer` ตรวจหน้า Phone และการสลับพื้นที่ระหว่างสาย

## เกณฑ์รับงานเมื่อพัฒนา

1. โทรออกถึงเบอร์ลูกค้าหรือพนักงานด้วยการพิมพ์หรือวางหมายเลข ใช้รูปแบบสากลได้เมื่อ policy อนุญาต และพิสูจน์ว่า UI กับประวัติ Phone ทำงานโดยไม่มี Cus360 ID เลือกเบอร์จากสมุดรายชื่อและโทรกลับจากประวัติได้
2. รับ ปฏิเสธ ปิดไมค์ วางสาย และสลับพื้นที่ได้ ประวัติ Phone แสดงผลจริงของสาย ทดสอบว่าการโทรเข้า DID ของ Phone ไปถึงผู้รับที่กำหนดโดยไม่สร้างงานในคิว
3. พนักงานที่ไม่มีสิทธิ์ Agent ใช้ Phone ได้ ตรวจการอ่านประวัติข้ามผู้ใช้และข้าม tenant, trunk และ Caller ID ผิด tenant, สิทธิ์ที่ถูกเพิกถอน, หมายเลขที่ผิดนโยบาย และการส่งคำขอซ้ำ
4. พิสูจน์การบังคับ hard restriction ที่ใช้กับเบอร์ปลายทาง รวมเส้นทางหมายเลขที่ไม่มีใน Cus360 และตรวจว่าช่องทาง Phone ใช้ข้ามนโยบายสายลูกค้าไม่ได้ ทดสอบการแย่งสิทธิ์เสียงระหว่าง Phone และ Contact Center ที่ boundary จริง
5. ตรวจ Unit ของ call state, การตรวจหมายเลข และสิทธิ์ ตรวจ Integration ที่ authorization, history, event classification และ SIP boundary ใช้เสียงทดสอบสองปลายทางบน dev แยกและตรวจคีย์บอร์ดที่ 1280/1440 ทั้ง TH และ EN

## ประเด็นที่ต้องยืนยันก่อนพัฒนา

1. **การอนุมัติหมายเลขที่ไม่มีข้อมูลลูกค้า** — ตัดสินใน [ADR-040](../adr/040-phone-number-approval.md) กำหนดสัญญารองรับหมายเลขทั่วไป ให้ยังบังคับข้อจำกัดที่ใช้กับเบอร์นั้นโดยไม่เพิ่มขั้นตอน Cus360 ให้ผู้ใช้
2. **การเปิดใช้และค่าโทร** — กำหนดสิทธิ์ Phone, Caller ID/DID, trunk, ประเทศปลายทาง และโควตาต่อ tenant เสนอเปิด pilot บน trunk ทดสอบตามขอบเขตที่อนุมัติ
3. **การใช้เสียงระหว่างกะและอายุประวัติ** — เสนอคงลำดับสิทธิ์ให้สายลูกค้าก่อน และเก็บประวัติ Phone 180 วันใน pilot

## สถานะการพัฒนา

**ขั้นที่ 1 (9 ธันวาคม 2569)** — เส้นทางโทรออกตาม [ADR-040](../adr/040-phone-number-approval.md)

- Contact Governance: `PhoneNumberAuthorizationService` (`apps/contact-governance/src/phone-number-authorization.ts`) แปลงเบอร์ด้วย `normalizeC360Phone` แล้วตัดสิน บันทึกใน `cg_decision_logs` ด้วย purpose `PHONE_DIRECT` เก็บ HMAC แทนเบอร์ อายุ 60 วินาที
- API: `POST /api/v1/phone/calls` body `{ number, clientRequestId }` ต้องมี realm role `phone.use` และ entitlement `module_phone: true` และผู้ใช้ต้องมี SIP extension ตอบ `dialing`/`failed` พร้อม `callId` (คำขอซ้ำได้สายเดิม) หรือ `blocked` พร้อมเหตุที่ผู้ใช้เห็นได้ (`INVALID_NUMBER`, `DESTINATION_NOT_ALLOWED`, `DESTINATION_RESTRICTED`, `PHONE_NOT_AVAILABLE`, `PHONE_DEVICE_NOT_AVAILABLE`)
- ตาราง `phone_calls`: หนึ่งแถวต่อ decision (`decision_id` unique) แอปแก้ได้เฉพาะสถานะ `PENDING` → `DIALING`/`FAILED`
- Telephony: `PhoneCallDispatcher` (`apps/telephony/src/phone-call-dispatcher.ts`) ทำงานใน dispatch loop ของ managed voice ทุกวินาที claim แถวแบบ `SKIP LOCKED` และ commit ก่อน originate จึงโทรได้ไม่เกินหนึ่งครั้ง ตรวจซ้ำ: decision เป็น ALLOW ของ Phone, ของผู้ใช้และคำขอนี้, ไม่หมดอายุ, HMAC ตรงเบอร์, ค่าโทรออกของ tenant ยังเปิดและประเทศยังอนุญาต แล้วดังเครื่องผู้ใช้ก่อน เมื่อรับสาย bridge ไปเบอร์ผ่าน Kamailio ด้วย caller ID ของ tenant (เส้นทางเดียวกับ #1126) ขาสายของ Phone มี `dcontact_phone_call_id` และไม่เข้า routing ของสายลูกค้า
- เปิดใช้: ตั้ง env `PHONE_NUMBER_HASH_KEY` ค่าเดียวกันทั้ง API และ Telephony (อย่างน้อย 32 ตัวอักษร ห้ามเปลี่ยนระหว่างมีคำขอค้าง), Telephony ต้องเปิด managed voice และตั้ง dial template ของเบอร์ภายนอก (#1126), tenant ต้องเปิดค่าโทรออกของ #1129 และ entitlement `module_phone`, ผู้ใช้ต้องมี role `phone.use` (realm ที่มีอยู่แล้วรัน `scripts/link-keycloak-dev-identity.mjs` หรือเพิ่ม role เองใน Keycloak)

**ข้อจำกัดของขั้นที่ 1:**

- โทรได้เฉพาะผู้ใช้ role `AGENT` ที่มี extension เพราะ SIP credential และ directory ของ FreeSWITCH ออกให้ Agent เท่านั้น ผู้ใช้อื่นได้ `PHONE_DEVICE_NOT_AVAILABLE` จนกว่าจะขยายในขั้นที่ 3
- ยังไม่ตรวจว่าผู้ใช้กำลังมี offer หรือสายลูกค้าอยู่ และ presence ไม่เห็นสาย Phone (ขา Phone ไม่เข้า routing ของสายลูกค้า) ลำดับสิทธิ์เสียงตามข้อยุติข้อ 3 ทำในขั้นที่ 3

ทดลองสายจริงบน Solo ผ่าน 9 ธันวาคม 2569 (`scripts/solo-phone-trial.sh`)

**ขั้นที่ 2 (10 ธันวาคม 2569) — backend**

- ผลสาย: Telephony อ่าน `CHANNEL_ANSWER`/`CHANNEL_HANGUP_COMPLETE` ของขา Phone (`apps/telephony/src/phone-call-outcomes.ts`) เก็บเวลาที่เครื่องผู้ใช้รับ ปลายทางรับ จบสาย hangup cause และผู้วาง ปิดสายที่ขาหายโดยไม่มี event และลบประวัติเกิน 180 วัน
- API: `GET /api/v1/phone/calls?before=&limit=` ประวัติของฉัน (ใหม่ก่อน แบ่งหน้าด้วย cursor), `GET /api/v1/phone/calls/:id` สถานะสายปัจจุบัน, `POST /api/v1/phone/calls/:id/hangup` สถานะที่ผู้ใช้เห็น: `device_ringing`, `ringing`, `active`, `completed`, `not_answered`, `busy`, `cancelled`, `failed`
- Device Hub: `POST /api/v1/workspace/agent/voice-devices/commands` รับ `phoneCallId` แทน `interactionId` สำหรับ mute/unmute/hangup ของสาย Phone ที่ยังอยู่ (ยังต้องมี role `agent` และ work session lease เหมือนคำสั่งเดิม ผู้ใช้ที่ไม่ใช่ Agent ปิดไมค์ที่ D-Phone ของตัวเองจนถึงขั้นที่ 3)
- ผลของเครื่องผู้ใช้ก่อนรับสายตัดสินด้วยกติกาเดียว ไม่ว่า event วางสายหรือ `-ERR` ของ originate มาก่อน: ผู้ใช้ปฏิเสธหรือขอวางเป็น `cancelled` อย่างอื่นเป็น `failed`; extension ที่ลงทะเบียนหลายเครื่อง ขาใดที่ไม่ใช่ขาปลายทางถือเป็นเครื่องผู้ใช้ และไม่นับ `LOSE_RACE`
- แอปลบแถว `phone_calls` ได้เฉพาะแถวที่เกิน 180 วัน (RLS policy แบบ restrictive)

**หน้าจอ:** พื้นที่ Phone บน rail ของ Workspace (`/#phone`, role `phone.use` + entitlement `module_phone`) ซ้ายเป็นแป้นกดหรือการ์ดสายปัจจุบัน (ติดตามทุก 1 วินาที, วางสาย, โทรอีกครั้ง) ขวาเป็นประวัติของฉัน 180 วันพร้อมปุ่มโทรอีกครั้ง; ปิดไมค์ทำที่ D-Phone ของผู้ใช้

**ยังไม่ทำ:** ปิดไมค์จากหน้า Phone (ต้องมี lease ของ work session), rate limit ร่วมบน Redis และนับ identity เก่าที่มีตัวคั่นก่อนเปิดจริง

**ขั้นที่ 3 รอบแรก (10 ธันวาคม 2569) — สายเข้าเบอร์ Phone และงานลูกค้ามาก่อน**

- เส้นทางสายเข้า: Kamailio จับคู่เบอร์ (DID) กับ tenant และรหัส `route_to` ช่วง 3000–3999 → FreeSWITCH context `pstn` พักสายพร้อม `dcontact_phone_inbound=true` (ไม่รับสาย ผู้โทรได้ยินเสียงเรียก) → Telephony (`apps/telephony/src/phone-inbound.ts`) หาผู้รับจาก `phone_inbound_routes` ของ tenant แล้วให้เครื่องผู้ใช้ดัง 30 วินาที เมื่อเครื่องใดรับ จึงรับสายผู้โทรและ bridge
- `phone_calls` มี `direction` (`OUTBOUND`/`INBOUND`) และ `route_code` สายเข้าไม่มี decision ของ Governance เพราะผู้ใช้ไม่ได้เลือกเบอร์ เบอร์ผู้โทรเก็บเป็น E.164 หรือ NULL เมื่อซ่อนเบอร์ หนึ่งแถวต่อช่องสายผู้โทร (unique index) event พักสายซ้ำจึงไม่ทำให้ดังสองครั้ง
- ผลที่ผู้ใช้เห็น: `incoming` (เครื่องกำลังดัง), `active`, `completed`, `declined` (ปฏิเสธที่ D-Phone หรือกดปฏิเสธในหน้า Phone) และ `missed` (ไม่รับใน 30 วินาที, ผู้โทรวางก่อน, ไม่มีเครื่อง หรือติดงานลูกค้า) ผู้โทรได้ยินสายไม่ว่างเมื่อปฏิเสธหรือติดงาน
- งานลูกค้ามาก่อน (ข้อยุติข้อ 3): `lockPhoneVoiceState` ใน `@d-contact/db` ล็อกต่อผู้ใช้แล้วอ่านสถานะล่าสุดใน `agent_state_logs`, interaction ที่ `ASSIGNED`/`ACTIVE`/`WRAPUP` และสาย Phone ที่ยังไม่จบ ผู้ใช้ที่อยู่ในสถานะ `AVAILABLE`/`RESERVED`/`BUSY`/`ACW` หรือมีงานหรือสาย Phone ค้าง ไม่ถูกเรียกสายเข้า และโทรออกไม่ได้ (`PHONE_BUSY`) ใช้ล็อกเดียวกันทั้ง API และ Telephony
- กดพร้อมรับงานลูกค้าระหว่างสาย Phone ไม่ได้: `POST /api/v1/workspace/agent/availability` ตอบ 409 `PHONE_CALL_ACTIVE` ภายใต้ล็อกเดียวกัน Workspace บอกให้จบสายก่อน (การบังคับสถานะโดย Supervisor ยังไม่ตรวจ)
- event ทุกตัวของสายที่เข้าเบอร์ Phone (`dcontact_phone_inbound`) ไม่เข้า routing สายลูกค้าหรือ Kafka แม้สายถูกปฏิเสธก่อนถูก mark
- พฤติกรรมที่เปลี่ยนจากขั้นที่ 2: Agent ที่อยู่สถานะพร้อมโทรออกจาก Phone ไม่ได้แล้ว (`PHONE_BUSY`) ตามข้อยุติข้อ 3
- API: `GET /api/v1/phone/calls/current` สายที่ยังไม่จบของผู้ใช้; ประวัติมี `direction` และ `number` เป็น null ได้
- หน้าจอ: ขณะเปิดพื้นที่ Phone ตรวจสายเข้าทุก 2 วินาที แสดงการ์ด **สายเข้า** พร้อมปุ่ม **ปฏิเสธ** (รับสายที่ D-Phone) ประวัติบอกว่าเป็นสายเข้าหรือโทรออก สายซ่อนเบอร์ไม่มีปุ่มโทรอีกครั้ง

**ขั้นที่ 3 รอบสอง (10 ธันวาคม 2569) — ปิดไมค์และแจ้งสายเข้า**

- ปิด/เปิดไมค์จากการ์ดสายที่คุยอยู่: หน้า Phone อ่าน D-Phone ที่ผูกกับ work session (`GET /api/v1/workspace/agent/voice-devices` ให้ `leaseId` และ `status.muted`) แล้วสั่ง `mute`/`unmute` พร้อม `phoneCallId` ทุก 2 วินาทีอ่านซ้ำ ไมค์ที่ปิดที่ D-Phone จึงแสดงด้วย ไม่มี D-Phone ที่ผูกไว้หรือ Device Hub ปิด = ไม่แสดงปุ่ม (ปิดไมค์ที่ D-Phone)
- แจ้งสายเข้าเมื่อไม่ได้อยู่หน้า Phone: shell ของ Workspace ถาม `calls/current` ทุก 3 วินาทีเมื่อผู้ใช้มีพื้นที่ Phone แสดงกล่องกลางล่าง "สายเข้าจาก …" พร้อมปุ่มไปหน้าโทรศัพท์ และประกาศผ่าน live region ได้ 403/404 แล้วหยุดถาม

**ขั้นที่ 3 รอบสอง — สาย Phone ไม่ผูก lease (owner เลือก ข ใน ADR-040, 10 ธันวาคม 2569)**

- D-Phone ของผู้ใช้ `phone.use` ลงทะเบียน identity `p<device id>` ของตัวเองเมื่อไม่ได้แนบ lease เบอร์ Phone จึงดังได้แม้ไม่ได้เปิด Workspace และสำหรับผู้ใช้ที่ไม่ใช่ Agent
- Telephony เรียก `user/phone-<extension>` ปลายทางเดียว ส่วน directory แยก `phone-<extension>` ชั้นเดียวไปที่ registration ของ lease (ถ้ามี) และทุกเครื่องบนสาย Phone; originate ไม่ตั้ง `origination_uuid` เพราะจะดังแค่เครื่องแรก
- D-Phone desktop แสดง "พร้อมรับสายโทรศัพท์" เมื่ออยู่บนสาย Phone
- แอปมือถือ (#1162): หน้าหลักบอกสถานะสาย Phone, ผู้ใช้ที่ไม่มี role `agent` ไม่เห็นงานลูกค้า
- push (ADR-039 ข้อ 6): มือถือส่ง token FCM ให้ Hub (protocol 1.3) เมื่อสาย Phone เข้า Telephony ส่ง push ถึงมือถือของผู้ใช้ที่ไม่ได้ต่อ Hub ก่อน แล้วรอจนเครื่องที่ปลุกลงทะเบียน SIP สูงสุด 15 วินาทีจึง originate ทั้งชุด (fork สร้างครั้งเดียว เครื่องที่ตื่นทีหลังจะไม่ได้ดัง) ผู้โทรวางระหว่างรอ = ไม่ originate push เป็น data message ที่มีแค่รหัสสาย แอปมี messaging service ของตัวเองที่ดังด้วยเสียงเรียกเข้า (ช่อง `phone-ring`, notification ประเภท call ข้อความจาก string ของแอป) และปลุกจอ แตะแจ้งเตือน (หลังปลดล็อก) แล้วแอปเปิดและต่อเอง เมื่อสายถูกรับที่เครื่องอื่นหรือจบ Telephony ส่ง `phone_call_end` (collapse key = รหัสสาย) ให้เครื่องที่ปลุกหยุดดัง ตอนจอดับหรือล็อก full-screen intent เปิด `IncomingCallActivity` หน้าสายเข้าแยกจากแอป (task ของตัวเอง ไม่ export ไม่มีข้อมูลผู้โทรหรือลูกค้า) มีแค่ "รับสายใน D-Phone" (ขอปลดล็อกแล้วเปิดแอป) และ "ไม่รับที่มือถือนี้" (หยุดดังที่เครื่องนี้ สายยังดังเครื่องอื่น) ตอนใช้เครื่องอยู่เป็น heads-up ที่มีปุ่มเดียวกัน `phone_call_end` ปิดหน้านี้ด้วย ตัวแอปเองไม่แสดงทับหน้าล็อก ถ้า Android 14+ ไม่ให้ full-screen intent จะปลุกจอด้วย wake lock แทน
- ผู้ใช้ที่ไม่มี Agent บน server (work-session ตอบ 404 `AGENT_NOT_FOUND`) D-Phone ทั้งคอมและมือถือแสดงแค่สายเบอร์ Phone ไม่พาไป Workspace
- ปิดไมค์จากหน้า Phone ไม่ต้องมี work session (11 ธันวาคม 2569): `GET/POST /api/v1/phone/calls/:id/microphone` (role `phone.use`) หา D-Phone ของผู้ใช้ที่ online และรายงาน `call: ACTIVE` เครื่องเดียว (ถ้าผู้ใช้มีงานเสียงลูกค้า เช่นถูกบังคับสถานะ ตัดเครื่องที่ผูก lease ออก, เหลือหลายเครื่อง = ไม่เดา) tenant ต้องมี `module_phone` (ไม่มี = 403) แล้วส่ง `mute`/`unmute` ผ่าน Device Hub ไม่มีเครื่องบนสาย = ไม่แสดงปุ่ม; `POST` ตอบ 409 `DEVICE_NOT_IN_CALL` หน้า Phone ใช้ทางนี้ทั้งเครื่องที่ผูก lease และเครื่องบนสาย Phone ทางเดิม `voice-devices/commands` + `phoneCallId` ยังรับอยู่
- ค้าง: รับสายจากหน้าล็อกโดยไม่ต้องเปิดแอป (ConnectionService), ผู้ใช้ไม่ใช่ Agent เพิกถอนเครื่องเอง

**กำหนดเบอร์ Phone ให้ผู้ใช้ (operator)** — ยังไม่มีหน้าจัดการ ใช้ SQL สองฐาน

```sql
-- ฐาน voice edge (ADR-038): เบอร์ → tenant และรหัส Phone
INSERT INTO number (e164, tenant_domain, trunk_id, route_to) VALUES ('021000013', '<sip domain>', '<trunk>', '3001');
-- ฐานแอป ในฐานะเจ้าของฐาน (แอปอ่านได้อย่างเดียว)
INSERT INTO phone_inbound_routes (tenant_id, route_code, user_id, updated_by_subject, reason)
VALUES ('<tenant id>', '3001', '<user id>', '<operator>', '<เหตุผล>');
```

ผู้รับต้องมี SIP extension และ tenant ต้องเปิด entitlement `module_phone` ปิดเบอร์ด้วย `enabled = false` ในตารางใดตารางหนึ่ง

**ยังไม่ทำในรอบนี้ (ขั้นที่ 3 ส่วนถัดไป)**

- ผู้ใช้ที่ไม่ใช่ Agent: SIP credential ผูกกับ work session lease ของ Agent (`agent_sip_credentials`) จึงยังโทรเข้าออกไม่ได้ ต้องออกแบบ credential ของเครื่อง Phone แยก
- ทดลองสายจริงบน dev/Solo: ต้องเพิ่มเบอร์ใน voice edge, reload dialplan ของ FreeSWITCH และใช้ Asterisk sim-carrier โทรเข้า
- header `X-DContact-Domain` เลือก tenant และ (สำหรับเบอร์ Phone) เครื่องพนักงานรายคน ตรวจแล้วรอบสอง: บน Solo ACL `dcontact_pstn_sim` อนุญาตเฉพาะ IP ของ voice VM (Kamailio) และ Kamailio ลบ `X-DContact-*` ที่มาจากภายนอกก่อนใส่ค่าของตัวเอง มี test กันถอยกลับใน `scripts/freeswitch-config.test.mjs` ส่วน ACL ของ dev (`infra/freeswitch/conf`) ยังเชื่อทุก container ใน docker network ตามเดิม (ใช้กับ SIPp เท่านั้น) carrier จริงต้องผ่าน Kamailio เสมอ
- Telephony restart ระหว่างเครื่องดัง: ผู้โทรรอจนครบ `park_timeout` 45 วินาที และสายถูกปิดเป็นไม่ได้รับโดย sweep ภายใน 3 นาที
