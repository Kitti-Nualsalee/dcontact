# ADR 039: D-Phone เป็นแอป softphone แยกบนคอมและมือถือ ควบคุมจาก Workspace ผ่าน server

- สถานะ: Accepted — owner ยืนยัน 2 ธันวาคม 2569; ส่วนเพิ่มข้อ 5 และข้อ 10 owner สั่ง 18 ธันวาคม 2569 ([#1340](https://github.com/Kitti-Nualsalee/dcontact/issues/1340))
- ต่อยอด [ADR-037](037-external-softphone-control.md): เส้นทางควบคุมของ external softphone ตัวใหม่ผ่าน server ไม่ใช่ช่องทางในเครื่องเดียวกัน
- แก้บางส่วนของ [ADR-026](026-frontend-app-split.md): ข้อ 2 (lease มีเครื่องเสียงที่ใช้งาน), ข้อ 7 (client แบบ native ตัวแรกคือแอป softphone) และข้อ 8 (Agent รับสายบนมือถือได้)
- คงไว้: Router และ API เป็นผู้ยืนยัน Interaction กับ WRAPUP ตาม ADR-037, lease หนึ่งอันต่อ Agent ต่อ tenant ตาม ADR-026 และเสียงของ Agent ตาม [ADR-038](038-single-voice-stack-tenant-trunks.md) ข้อ 6

## บริบท

owner ต้องการ softphone ที่ทำเอง ใช้ได้ทั้งบนคอมและมือถือ ทำงานเบื้องหลังได้ และรับสายได้แม้ไม่ได้เปิดหน้าจอ เพื่อรองรับ Agent ภาคสนาม โดย Workspace ยังมี Softphone control ("หน้ากาก") ให้สั่งและดูสถานะสาย และต้องมีตัวจำลองไว้ทดสอบ

สิ่งที่มีวันนี้ตาม ADR-037:

- D-Phone เป็น Chrome extension ที่ถือ WebRTC/SIP Workspace ส่งคำสั่งผ่าน Chrome Port ซึ่งใช้ได้เฉพาะในเครื่องเดียวกัน
- คำสั่งมี `configure`, `register`, `unregister`, `accept`, `reject` และ `hangup` ยังไม่มีพักสายหรือโอนสาย
- Workspace ขอ SIP credential ด้วย Work Session Lease แล้วส่งต่อให้ D-Phone ผ่าน Port
- `external-simulator` เก็บสถานะใน memory ของ Workspace ไม่แตะ SIP, Interaction หรือ routing

ข้อจำกัดที่ทำให้ต้องตัดสินใหม่:

1. Workspace บนคอมสั่ง softphone บนมือถือผ่านช่องทางในเครื่องไม่ได้
2. เบราว์เซอร์และ PWA รับสายไม่ได้เมื่อแอปอยู่เบื้องหลังหรือจอล็อก มือถือต้องใช้หน้าจอรับสายของระบบ (CallKit บน iOS, ConnectionService บน Android) ซึ่งต้องเป็นแอป native
3. การรับสายคือการที่ softphone ตอบ SIP ของขา Agent managed routing รอ `CHANNEL_ANSWER` จากขานี้ server ตอบแทนเครื่องไม่ได้ จึงต้องมีช่องส่งคำสั่งไปถึงเครื่อง

## การตัดสินใจ

### 1. D-Phone เป็นตระกูลแอป external softphone

| ชนิดเครื่อง | เทคโนโลยี | หมายเหตุ |
| --- | --- | --- |
| `desktop` | Electron (TypeScript) ใช้ `sip.js` และ transport เดิมของ D-Phone | Windows ก่อน อยู่ใน tray เปิดเองตอนเปิดเครื่อง แจ้งเตือนของระบบ และ hotkey ทั้งระบบ |
| `mobile` | React Native (TypeScript) กับ WebRTC และ `sip.js` พร้อม CallKit/ConnectionService | Android ก่อน แล้ว iOS |
| `chrome-extension` | D-Phone เดิมตาม ADR-037 | ต่อ Hub ด้วย protocol ในข้อ 7 ตั้งแต่ [#1186](https://github.com/Kitti-Nualsalee/dcontact/issues/1186) ดู [dphone-extension.md](../dphone-extension.md) ระบบที่ไม่เปิด Hub ใช้เส้นทางเดิม |
| `simulator` | โปรแกรมไม่มีหน้าจอ | ดูข้อ 8 |

Workspace ยังเป็น web app และ deploy แยกจากแอป softphone แอป `desktop` ไม่ห่อ Workspace ในรอบนี้ ส่วน native ที่ต้องแจกจ่ายและอัปเดตจึงมีขนาดเล็ก และอายุของเสียงไม่ผูกกับหน้า Workspace ตามเจตนาของ ADR-037

### 2. ทุกคำสั่งผ่าน Device Hub ที่ server

- Device Hub อยู่ใน `apps/api` เคียงกับ work-session เครื่องแต่ละเครื่องต่อ WSS ค้างไว้กับ Hub เมื่อ API มีหลาย replica ให้ส่งคำสั่งข้าม replica ด้วย Redis ที่ API ใช้อยู่
- Softphone control ใน Workspace เรียก API เท่านั้น ไม่ติดต่อเครื่องโดยตรง จึงใช้ได้เหมือนกันไม่ว่าเครื่องเสียงจะอยู่ในคอมเดียวกัน คอมอีกเครื่อง หรือมือถือ
- หน้ากากแสดงข้อมูลสองแหล่ง สถานะสายมาจาก Router/Interaction เหมือนเดิม ส่วนสถานะเครื่อง (ต่ออยู่ ลงทะเบียน SIP ไมค์พร้อม) มาจาก Hub

### 3. แบ่งคำสั่งตามผู้ลงมือ

| คำสั่ง | ผู้ลงมือ | สิ่งที่ยืนยันผล |
| --- | --- | --- |
| รับสาย, ปฏิเสธสาย | เครื่อง (ตอบ SIP ของขา Agent) | event ของ telephony ที่ Router รับ |
| วางสาย | server สั่ง FreeSWITCH ผ่าน `apps/telephony` | event ของ telephony |
| ปิดไมค์, เลือกอุปกรณ์เสียง, ทดสอบเสียง | เครื่อง | สถานะที่เครื่องรายงานกลับ |
| พักสาย, โอนสาย, consult (ยังไม่มี) | server เมื่อเพิ่มความสามารถนี้ | event ของ telephony |

- คำตอบรับจากเครื่อง (ack) บอกเพียงว่าเครื่องได้รับคำสั่ง ไม่ถือว่าสายเปลี่ยนสถานะ หน้ากากเปลี่ยนสถานะสายเมื่อ Router ยืนยันเท่านั้น
- การวางสายไม่พึ่งเครื่อง จึงวางได้แม้เครื่องหลุดจาก Hub
- การรับสายกดได้จากหน้ากาก จากแอป และจากหน้าจอรับสายของระบบมือถือ Hub รับคำสั่งแรกต่อ offer คำสั่งซ้ำได้ผลเดิม
- คำสั่งมี `commandId` และใช้ลำดับสถานะของ `RemoteCommandCoordinator` ใน `packages/workspace-session` (PENDING, APPLIED, REJECTED และ CONTROL_DEGRADED เมื่อไม่รู้ผลภายในเวลา)

### 4. เครื่อง login และขอ SIP credential เอง

- แอปยืนยันตัวกับ Keycloak ด้วย Authorization Code + PKCE ผ่านเบราว์เซอร์ของระบบ เก็บ refresh token ในที่เก็บความลับของระบบปฏิบัติการ
- (#1186) `chrome-extension` ไม่มีที่เก็บความลับของ OS ให้ใช้ จึงเก็บ token ในหน่วยความจำของ Chrome เท่านั้น และเข้าใหม่จาก SSO ของเบราว์เซอร์
- เครื่องลงทะเบียนเป็นระเบียนต่อ tenant ต่อ user (รหัสเครื่อง ชนิด เวอร์ชันแอป และ push token ของมือถือ) ตารางอยู่ใต้ RLS ของ tenant Admin เพิกถอนเครื่องได้เมื่อเครื่องหาย
- เครื่องขอ SIP credential จาก API เอง โดย credential ยังผูกกับ Work Session Lease เหมือนเดิม Workspace ไม่ถือและไม่ส่งต่อ credential ของเครื่องชนิดใหม่
- การผูกเครื่องด้วย QR จาก Workspace เป็นงานภายหลัง

### 5. Work Session Lease อันเดียว เพิ่มเครื่องเสียงที่ใช้งาน

- lease ยังมีหนึ่งอันต่อ Agent ต่อ tenant และ lease มีเครื่องเสียงที่ใช้งานได้ไม่เกินหนึ่งเครื่อง
- ใช้ได้สองรูปแบบ
  - Workspace ถือ lease และรับ offer ส่วนเครื่องแนบกับ lease นั้นเพื่อถือเสียง
  - แอปมือถือถือ lease เองและถือเสียงด้วย สำหรับ Agent ภาคสนามที่ไม่ได้เปิด Workspace ซึ่งต้องเพิ่ม surface ของ lease
  - (#1340) แอป `desktop` ถือ lease เองได้แบบเดียวกับมือถือ ใช้ surface `dphone` เดิม Agent ที่ทำงานใน CRM ของลูกค้าจึงไม่ต้องเปิด Workspace ทิ้งไว้
  - (#1340) dphone embed ใน CRM ของลูกค้าถือ lease ด้วย surface `embedded` และใช้เครื่องที่แนบผ่าน Hub เป็นเครื่องเสียง แบบเดียวกับ Workspace
- ทุกรูปแบบใช้กติกา takeover เดิม ช่องทางที่เปิดทีหลังไม่แย่ง lease เอง ผู้ใช้ต้องยืนยัน
- (#1340) ข้อยกเว้นข้อเดียว: lease ที่ heartbeat ขาดเกินกำหนดและเหลือแต่งานรอสรุปผล (ไม่มีสายหรือแชตที่กำลังคุย) ผู้ใช้คนเดิมย้ายมาจากช่องทางอื่นได้หลังยืนยัน เพราะที่เดิมไม่มีใครสรุปผลให้ได้ งานรอสรุปผลผูกกับ Agent จึงตามมาที่ lease ใหม่เอง ระบบเขียน audit ที่แถว TAKEOVER และ event `interaction.wrapup_moved` ที่งานแต่ละชิ้น งานที่ยังคุยอยู่ยังกันการย้ายเหมือนเดิม
- ช่องทางที่ถือ lease เองต้องสรุปผลหลังสายได้ตาม policy ของ tenant (ผลการติดต่อ, เหตุผล Not Ready) ไม่งั้น Agent จะไม่ได้สายถัดไป
- Agent เป็น AVAILABLE สำหรับงานเสียงได้เมื่อเครื่องเสียงลงทะเบียน SIP แล้วและไมค์พร้อม
- การสลับเครื่องเสียงต้องยืนยัน ห้ามทำระหว่างมีงาน และเขียน audit ทุกครั้ง ตามกติกา takeover เดิม
- เครื่องหลุดตอนว่าง: เมื่อ heartbeat ขาดเกินกำหนด server เปลี่ยน Agent เป็นไม่พร้อมรับงานเสียง เครื่องหลุดระหว่างสาย: lease ไม่หมดอายุตามกติกาเดิม และสายจบตามการตรวจเสียงของ FreeSWITCH

### 6. สายเข้าเมื่อแอปมือถืออยู่เบื้องหลัง

- เพิ่ม Notification service เป็นผู้ส่ง push: Android ใช้ FCM แบบ high priority คู่กับ ConnectionService ส่วน iOS ใช้ VoIP push คู่กับ CallKit
- ลำดับ: มี offer → ส่ง push → แอปตื่น ต่อ Hub และลงทะเบียน SIP → เครื่องรายงานว่าพร้อม → server จึง originate ขา Agent
- เวลาของ offer (วันนี้ 20 วินาที) ต้องครอบเวลาปลุกเครื่อง ค่าที่ใช้กำหนดหลังวัดบนเครื่องจริง
- push มีเฉพาะรหัส offer และชื่อคิว ไม่มีชื่อหรือเบอร์ของลูกค้า แอปดึงรายละเอียดหลังยืนยันตัวแล้ว
- แอป `desktop` ไม่ใช้ push เพราะต่อ Hub ค้างไว้จาก tray
- ไซต์ on-prem ที่ไม่ต่ออินเทอร์เน็ตส่ง push ไม่ได้ การรับสายเบื้องหลังบนมือถือจึงใช้ไม่ได้ในไซต์แบบนั้น

### 7. Device protocol v1

- ข้อความ JSON บน WSS มีเลขเวอร์ชันกำกับ schema อยู่ใน package ร่วมที่ server และทุกแอปใช้
- กลุ่มข้อความ: เครื่องแนะนำตัวพร้อมความสามารถ, สถานะเครื่อง, heartbeat, คำสั่งจาก Hub, คำตอบรับ และการแจ้ง offer กับการยกเลิก offer
- Hub ปฏิเสธเวอร์ชันหลักที่ไม่รองรับ และกำหนดเวอร์ชันแอปขั้นต่ำได้
- มี contract test ชุดเดียวที่เครื่องทุกชนิดต้องผ่าน แนวเดียวกับ [qm-asr-provider-protocol.md](../qm-asr-provider-protocol.md)
- รายละเอียดข้อความเขียนเป็นเอกสาร spec เมื่อเริ่มงานข้อนี้

### 8. ตัวจำลอง

- Device simulator เป็นโปรแกรมไม่มีหน้าจอที่พูด protocol v1 ใช้ทดสอบ Hub และหน้ากากใน CI และ dev โดยไม่ต้องมีเสียง
- เปิดรับเครื่องชนิด `simulator` ได้เฉพาะ environment ที่ไม่ใช่ production ด้วย flag ฝั่ง server
- คงหลักของ ADR-037: ตัวจำลองไม่เขียนสถานะ Interaction เอง การทดสอบที่ต้องมีสายใช้คู่กับ SIPp หรือ ESL จำลองตามแนวที่ใช้อยู่
- `external-simulator` ใน Workspace ยังอยู่จนกว่าหน้ากากจะย้ายมาใช้ Hub

### 9. ความปลอดภัยและการแยก tenant

- การต่อ Hub ยืนยันด้วย access token tenant และ user มาจาก token เท่านั้น Hub ส่งคำสั่งได้เฉพาะไปยังเครื่องของ user เดียวกัน ใน tenant เดียวกัน ภายใต้ lease เดียวกัน
- การแนบเครื่อง สลับเครื่อง เพิกถอนเครื่อง และคำสั่งควบคุมสาย เขียน audit
- SIP credential ถูกเพิกถอนเมื่อปล่อย lease หรือเพิกถอนเครื่อง (แก้ 10 ธันวาคม 2569 โดย [ADR-040](040-phone-number-approval.md): เครื่องของผู้ใช้ `phone.use` มี credential สาย Phone ของตัวเองที่ไม่ผูก lease ใช้รับสาย Phone เท่านั้น)
- แอปไม่พาไปหน้า login ระหว่างมีสาย ตาม ADR-026 ข้อ 4
- push token เก็บต่อ tenant ความลับของ FCM และ APNs เก็บตามแนวทาง secret เดิม ไม่เก็บใน repo

### 10. CRM ของลูกค้า (#1340)

ลูกค้าเลือกได้ตามความพร้อม ใช้พร้อมกันได้มากกว่าหนึ่งแบบ

| แบบ | CRM ต้องทำอะไร | Agent ได้อะไร |
| --- | --- | --- |
| แอป `desktop` อย่างเดียว | ไม่ต้องทำ | รับงาน คุยสาย สรุปผลในแอป |
| แอป `desktop` เปิด URL ของ CRM | ไม่ต้องทำ Admin ตั้ง URL template ใน Console | เบราว์เซอร์เปิดหน้าลูกค้าใน CRM เมื่อรับสาย |
| dphone embed คุมแอป `desktop` | วาง `<dphone-launcher>` และอนุญาต iframe | screen-pop, รับ/วาง, click-to-call และบันทึกกิจกรรมในหน้า CRM เสียงอยู่ที่แอปจึงไม่หลุดเมื่อรีโหลด CRM |

URL template:

- ตั้งต่อ tenant เป็น `https` เท่านั้น ตัวแปรถูก encode เสมอ และการแก้เขียน audit
- แอปเปิดใน browser ของระบบเมื่อรับสาย (ค่าเริ่มต้น) หรือเมื่อสายดัง
- ค่าในตัวแปรผ่านระดับ screen-pop และการซ่อนเบอร์ ([#1298](https://github.com/Kitti-Nualsalee/dcontact/issues/1298)) เดียวกับ embed เบอร์ที่ห้ามแสดงเป็นค่าว่าง และถ้า URL ต้องใช้เบอร์อย่างเดียวแอปจะไม่เปิด
- แอปไม่เปิด URL เมื่อ embed ถือ lease อยู่ เพราะ CRM เด้งข้อมูลเองแล้ว
- เบอร์ใน URL ไปถึง browser และประวัติของเครื่อง Agent ซึ่งลูกค้าต้องยอมรับเมื่อเลือกแบบนี้ ระบบไม่ส่งไปที่อื่นเพิ่ม

webhook และช่องทาง realtime ที่ให้ CRM เด้งเองอยู่ใน Integration Platform (I2) ไม่อยู่ใน ADR นี้

## ทางเลือกที่ปัดตก

- สั่งกันตรงระหว่าง Workspace กับเครื่อง (Chrome Port, socket ในเครื่อง): ใช้ได้เฉพาะเครื่องเดียวกัน ไม่รองรับมือถือ
- ควบคุมผ่าน SIP เช่น header ให้รับสายอัตโนมัติ: ส่งสถานะไมค์และสถานะแอปไม่ได้ และผูกสิทธิ์ต่อ tenant ต่อ lease ยากกว่าช่องทางที่ยืนยันด้วย token
- ให้เครื่องถือสายค้างกับ FreeSWITCH ตลอดกะแล้ว server เชื่อมลูกค้าเข้ามา: รับสายเร็วและ server คุมได้ทั้งหมด แต่เปลืองแบตเตอรี่และ data ของมือถือ ใช้ช่องสายหนึ่งช่องต่อ Agent ตลอดเวลา และไมค์เปิดค้าง
- ห่อ Workspace ทั้งตัวด้วย Electron แล้วฝัง softphone ไว้ข้างใน: อายุของเสียงกลับไปผูกกับ Workspace และไม่ช่วยมือถือ
- PWA บนมือถือ: รับสายเบื้องหลังไม่ได้
- (#1340) embed ใน CRM ถือเสียงในหน้า CRM เองเป็นทางเดียว: ลูกค้าที่ฝัง iframe ได้ใช้ได้ แต่รีโหลดหน้า CRM แล้วสายหลุด จึงให้ใช้เครื่องผ่าน Hub ได้ด้วย
- softphone สำเร็จรูป: ไม่มีช่องควบคุม ไม่รู้จัก lease และรับ credential ต่อ tenant แบบที่ระบบออกไม่ได้

## ผลที่ตามมา

- มีส่วนประกอบใหม่: Device Hub, ตารางเครื่อง, Notification service, แอป `desktop` และแอป `mobile`
- แอป native ต้องมีการเซ็นโค้ด ช่องทางอัปเดต และการส่งขึ้น store ซึ่งเป็นภาระที่ ADR-026 ข้อ 7 เลื่อนไว้ ADR นี้รับภาระนั้นเฉพาะแอป softphone
- การเพิ่มเครื่องเสียงใน lease แตะ `apps/api`, presence และเงื่อนไขการออก SIP credential ต้องมี integration test กับฐานจริงและตรวจ RLS ของตารางใหม่
- เวลาปลุกเครื่องบนมือถือเป็นความเสี่ยงหลัก ต้องวัดกับสายจริงก่อนเปิดให้ผู้ใช้
- มือถือบนเครือข่ายผู้ให้บริการต้องใช้ TURN ตาม ADR-038 ข้อ 6
- การบันทึกเสียงยังทำที่ FreeSWITCH จึงได้ไฟล์เสียงเหมือนเดิมไม่ว่า Agent ใช้เครื่องชนิดใด
- D-Phone แบบ Chrome extension ใช้ต่อได้ และย้ายมา protocol v1 เป็นงานแยก

## นอกขอบเขต

- ฟีเจอร์เฉพาะธุรกิจของลูกค้าแต่ละกลุ่ม แอปนี้เป็น softphone ทั่วไปของ D-Contact
- แชทของ Agent บนมือถือ และการแจ้งเตือนอื่นนอกจากสายเข้า
- หน้าจองานของ Agent ในแอปมือถือ (ข้อมูลลูกค้า wrap-up เคส) — ปรับ 3 ธันวาคม 2569: owner เลือกให้มือถือเปลี่ยนสถานะและดูงานเองได้ ([#1115](https://github.com/Kitti-Nualsalee/dcontact/issues/1115)) รอบแรกรวมสรุปผลหลังสาย เพราะมือถือที่ถือ lease เองแต่สรุปผลไม่ได้จะไม่ได้สายถัดไป ใช้ surface `dphone` ที่มีอยู่แทนการเพิ่ม surface ใหม่ เคสยังอยู่นอกขอบเขต ส่วนข้อมูลลูกค้าปรับ 10 ธันวาคม 2569: owner เลือกให้มือถืออ่านลูกค้าที่ผูกกับงานของตัวเองได้แบบอ่านอย่างเดียว เปิดราย tenant ด้วย entitlement `module_dphone_customer` รายละเอียดใน [dphone-mobile.md](../dphone-mobile.md)
- ปุ่มบนหูฟัง (HID), โทรศัพท์ตั้งโต๊ะ IP และแอป macOS — โทรศัพท์ตั้งโต๊ะ SIP มีข้อเสนอแยกใน [ADR-044](044-sip-desk-phone.md) (Proposed)
- พักสาย โอนสาย และ consult ซึ่งยังไม่มีในระบบ

## ลำดับงาน

1. Device protocol v1, Device Hub, Device simulator และหน้ากากใน Workspace ที่ใช้ Hub (เปิดด้วย flag)
2. แอป `desktop` บน Windows
3. Notification service และแอป `mobile` บน Android พร้อมวัดเวลาปลุกเครื่องกับสายจริงบน Solo
4. แอป `mobile` บน iOS
5. ย้ายหรือเลิก D-Phone แบบ Chrome extension

## ข้อที่ owner ยืนยัน

owner ยืนยันทั้งหกข้อเมื่อ 2 ธันวาคม 2569

1. เทคโนโลยีของแอป: Electron สำหรับ `desktop` และ React Native สำหรับ `mobile`
2. ลำดับแพลตฟอร์ม: Windows ก่อน แล้ว Android แล้ว iOS (owner ยืนยันเพิ่ม 2 ธันวาคม 2569: พัฒนาและทดสอบแอป `desktop` บน macOS ก่อนเพราะยังไม่มีเครื่อง Windows ให้ CI build ตัวติดตั้ง Windows ทุก PR และยังส่งมอบ Windows เป็นแพลตฟอร์มแรก ดู [dphone-desktop.md](../dphone-desktop.md))
3. แอปมือถือถือ lease เองได้โดยไม่ต้องเปิด Workspace
4. ห้ามสลับเครื่องเสียงระหว่างมีสายในรอบแรก
5. D-Phone แบบ Chrome extension ยังใช้ต่อ และย้ายมา protocol v1 ภายหลัง
6. Agent ภาคสนามโทรผ่าน VoIP ของแอป ไม่ใช้ซิมของเครื่อง เพื่อให้บันทึกเสียงได้
