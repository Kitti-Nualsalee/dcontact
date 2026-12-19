# D-Phone desktop

แอป softphone ชนิด `desktop` ตาม [ADR-039](adr/039-dphone-device-hub.md) ติดตามงานที่ [#1106](https://github.com/Kitti-Nualsalee/dcontact/issues/1106)
โค้ดอยู่ที่ `apps/dphone-desktop` (Electron + TypeScript) และคุยกับ Device Hub ด้วย [Device protocol v1](dphone-device-protocol.md)

## ทำอะไรได้

- เข้าสู่ระบบด้วยบัญชี Agent ผ่านเบราว์เซอร์ของระบบ (Authorization Code + PKCE, loopback redirect) แอปไม่เห็นรหัสผ่าน
- เก็บ refresh token ด้วยที่เก็บความลับของระบบ (Keychain บน macOS, DPAPI บน Windows) เปิดแอปครั้งถัดไปไม่ต้อง login ใหม่ภายในอายุ session ของ Keycloak (สูงสุด 10 ชั่วโมง)
- ต่อ Hub ค้างไว้ ต่อใหม่เองแบบ backoff หยุดและบอกเหตุผลเมื่อ Hub ปิดด้วยรหัสที่ห้ามต่อใหม่ (เพิกถอน, เชื่อมต่อจากที่อื่น, รุ่นเก่า, ไม่ใช่ Agent)
- เมื่อ Agent เลือกเครื่องนี้ใน Workspace (แผง "D-Phone ของฉัน") แอปขอ SIP credential ผ่าน Hub แล้วลงทะเบียน SIP เอง ถ้าไม่สำเร็จลองใหม่ทุก 5/15/30/60 วินาที
- รับ/ปฏิเสธ/วางสาย/ปิดไมค์ได้ทั้งจากปุ่มในแอป, เมนูของไอคอนในแถบระบบ, ปุ่มลัดทั้งระบบ (`Ctrl+Alt+A` รับ, `Ctrl+Alt+H` วาง; บน macOS `⌘⌥A`, `⌘⌥H`) และจากหน้ากากใน Workspace ผ่าน Hub
- หน้าจอแบบ softphone: โลโก้ในวงแหวนสถานะ (เขียว พร้อมรับสาย / เหลือง กำลังรอ / แดง มีปัญหา พร้อมเหตุและปุ่มแก้), แท็บโทรศัพท์ ล่าสุด ตั้งค่า และธีมดำฟ้า (ค่าเริ่มต้น) กับฟ้าขาว ชุดสีเดียวกับมือถือ
- ระหว่างสาย: ชื่อและเบอร์ตามที่ SIP ส่งมา (ถูกซ่อนแสดง "ไม่แสดงเบอร์"), แป้นกดส่ง DTMF ในเสียง (RFC 4733), เปลี่ยนไมค์/ลำโพงกลางสาย
- สายล่าสุดอยู่ในหน่วยความจำเท่านั้น หายเมื่อปิดแอปหรือออกจากระบบ ไม่เขียนเบอร์ลูกค้าลงเครื่อง
- เน็ตสะดุดระหว่างสาย: ไม่ลงทะเบียน SIP ใหม่ทับสาย รอจนจบสาย ถ้าเสียงขาดเกิน 15 วินาทีหรือ WebRTC ล้ม แอปจบสายเอง
- สายเข้า: หน้าต่างขึ้นมาโดยไม่แย่งคีย์บอร์ด, แจ้งเตือนของระบบ, เสียงเรียกเข้า, ไอคอนกระพริบ (Windows) หรือ Dock เด้ง (macOS)
- ปิดหน้าต่างแล้วแอปยังอยู่ในแถบระบบ ออกจากแอปทุกทาง (เมนูในแถบระบบ, `⌘Q`, ออกจากระบบเครื่อง) ระหว่างมีสายต้องยืนยัน และก่อนออกแอปถอนการลงทะเบียน SIP และปิดการเชื่อมต่อกับ Hub
- เปิดเองตอนเข้าสู่ระบบเครื่องได้ (ตั้งในแอป ค่าเริ่มต้นเปิดเฉพาะแอปที่ติดตั้ง) และเปิดได้ครั้งละหนึ่งหน้าต่าง
- รับงานเองโดยไม่ต้องเปิด Workspace ([#1340](https://github.com/Kitti-Nualsalee/dcontact/issues/1340), ADR-039 ข้อ 5): แท็บ "งาน" ถือ Work Session Lease ด้วย surface `dphone` แบบเดียวกับแอปมือถือ (#1115) เลือกพร้อมรับสาย/ไม่พร้อม (พร้อมเหตุผลตาม policy ของ tenant)/ออฟไลน์ รับสาย สรุปผลหลังสาย (ผลการติดต่อตามคิว และโน้ตตามนโยบายสรุปผล) แล้วกลับเป็นพร้อมรับสาย ปิดแอปหรือออกจากระบบตอนว่างจะคืน lease ให้ ถ้า Workspace หรือที่อื่นถือ lease อยู่ แอปไม่แย่ง ทำงานเป็นเครื่องเสียงเหมือนเดิมและมีปุ่ม "ย้ายงานมาที่นี่" ที่ต้องกดยืนยัน (ย้ายไม่ได้ขณะที่นั่นมีสายหรือสรุปผลค้าง) renderer ต่อ API ตรงไม่ได้ (CSP) คำขอผ่าน main process ที่อนุญาตเฉพาะเส้นทางของ work session กับ Agent API และเติม token ให้ ส่วนที่ใช้ร่วมกับมือถืออยู่ใน `packages/agent-work`
- ภาษาไทย/อังกฤษ ข้อความอยู่ใน `src/locales`

ชื่อเครื่องที่ Hub เห็นคือ `D-Phone Windows` หรือ `D-Phone macOS` ไม่ใช้ชื่อเครื่องคอมเพราะอาจมีชื่อคน
รหัสเครื่องที่ Hub ออกให้เก็บแยกต่อเซิร์ฟเวอร์และต่อผู้ใช้ คอมที่ใช้ร่วมกันหลาย Agent จึงขึ้นเป็นคนละเครื่อง ถ้า Hub ไม่รู้จักรหัสที่เก็บไว้ แอปลงทะเบียนเป็นเครื่องใหม่เอง

เปิดแอปตอนยังไม่มีเน็ตหรือ Keycloak ล่มชั่วคราว แอปไม่ออกจากระบบ รอแล้วต่อเองเมื่อกลับมา (refresh token ยังใช้ได้)

## ตั้งค่าเซิร์ฟเวอร์

แอปที่ติดตั้งอ่าน `config.json` ในโฟลเดอร์ข้อมูลของแอป (Windows: `%APPDATA%\@d-contact\dphone-desktop\`, macOS: `~/Library/Application Support/@d-contact/dphone-desktop/`)
ผู้ดูแลระบบหรือตัวติดตั้งเป็นผู้วางไฟล์ แอปไม่เขียนไฟล์นี้เอง

```json
{
  "apiUrl": "https://api.example.com",
  "oidcIssuer": "https://id.example.com/realms/dcontact",
  "oidcClientId": "dphone-desktop"
}
```

- ต้องเป็น https ยกเว้น `localhost`/`127.0.0.1` สำหรับ dev
- env `DPHONE_API_URL`, `DPHONE_OIDC_ISSUER`, `DPHONE_OIDC_CLIENT_ID` มาก่อนไฟล์
- ไม่มีไฟล์และไม่ใช่แอปที่ติดตั้ง (รันจาก repo) ใช้ค่า dev stack: API `http://localhost:3000`, Keycloak `http://localhost:8081/realms/dcontact`
- ไม่มีไฟล์ในแอปที่ติดตั้ง แอปแสดงหน้า "ยังไม่ได้ตั้งค่าเซิร์ฟเวอร์"

## Keycloak

client `dphone-desktop` เป็น public client แบบ native app (PKCE S256, redirect `http://127.0.0.1/callback` ซึ่ง Keycloak รับทุกพอร์ต)
mapper และ client scope คัดลอกจาก client ต้นแบบ (`agent-desktop`) อายุ token เท่ากับ `dphone-embedded`

```bash
pnpm infra:identity:dphone-desktop
```

`pnpm infra:bootstrap` เรียกให้แล้ว realm ของ Solo ตั้งแล้ว 3 ธันวาคม 2569

## พัฒนาบน macOS

owner ไม่มีเครื่อง Windows จึงพัฒนาและทดสอบบน macOS ก่อน (2 ธันวาคม 2569) แพลตฟอร์มที่ส่งมอบแรกยังเป็น Windows ตาม ADR

```bash
pnpm --filter '@d-contact/dphone-desktop^...' build
pnpm --filter @d-contact/dphone-desktop dev
```

- `pnpm install` ไม่โหลด binary ของ Electron (root `pnpm.neverBuiltDependencies`) เพื่อไม่ให้ CI และ image ของ server โหลดเกือบ 100 MB `dev` เรียก `scripts/ensure-electron.mjs` ให้โหลดครั้งแรก
- ตัวช่วยทดลองที่ใช้ได้เฉพาะตอนรันจาก repo: `DPHONE_DEV_FAKE_MEDIA=1` ใช้ไมค์จำลองของ Chromium, `DPHONE_DEV_PRINT_LOGIN_URL=1` พิมพ์ URL เข้าสู่ระบบแทนการเปิดเบราว์เซอร์
- macOS ถามสิทธิ์ไมโครโฟนครั้งแรก ถ้าปฏิเสธไปแล้ว แอปมีปุ่มเปิดหน้าตั้งค่าไมโครโฟนของระบบ

## ตัวติดตั้ง

```bash
pnpm --filter @d-contact/dphone-desktop package:win   # NSIS .exe (รันบน Windows หรือ CI)
pnpm --filter @d-contact/dphone-desktop package:mac   # โฟลเดอร์ .app สำหรับลองบน Mac
```

workflow `D-Phone desktop` ใน CI build ตัวติดตั้ง Windows บน `windows-latest` ทุก PR ที่แตะแอป และเก็บไฟล์ไว้ 14 วัน
ตัวติดตั้งยังไม่ sign โค้ด Windows จะเตือน SmartScreen ตอนติดตั้ง owner ตัดสิน 2 ธันวาคม 2569 ให้ยังไม่ซื้อ certificate จนกว่าจะแจกให้ลูกค้า

## ความปลอดภัย

- renderer เป็น `sandbox` + `contextIsolation` ไม่มี Node เข้าถึงได้เฉพาะ `window.dphone` ที่ preload เปิดไว้ refresh token ไม่ข้ามไปฝั่ง renderer
- IPC ทุกตัวตรวจว่าผู้ส่งเป็นหน้าของแอปเอง ห้ามเปิดหน้าใหม่และห้ามเปลี่ยนหน้า
- อนุญาตสิทธิ์เฉพาะไมค์ (เสียงเท่านั้น) และเลือกลำโพง ให้หน้าของแอปเอง
- CSP ของหน้า: script จากแอปเท่านั้น ต่อออกได้เฉพาะ WebSocket (Hub, SIP และ work session) ส่วน REST ของ Agent ผ่าน IPC `api` ที่ main process กรองเส้นทาง/วิธี/header ก่อนส่งพร้อม token (`apiRequestAllowed`)
- WebRTC ใช้เฉพาะ interface ของ default route (`default_public_and_private_interfaces`) เพราะเครื่องที่มีหลายเครือข่าย (VPN, IPv6) ทำให้ FreeSWITCH สลับปลายทางเสียงระหว่าง DTLS handshake จนเสียงไม่มา พบตอนทดลองบน dev

## เปิดหน้า CRM เมื่อรับสาย (#1340 B1)

Admin ตั้ง URL template ต่อ tenant ใน Console **การฝัง (Integrations) → หน้า CRM ของสาย** (เปิดหน้าด้วย `CRM_URL=on` ใน env ของ API; ปิดอยู่ endpoint ไม่ถูก mount และแอปได้ 404 ซึ่งนับเป็นไม่ทำอะไร)

- template เป็น `https` เท่านั้น ตัวแปรที่รองรับ `{phone}` `{interactionId}` `{queue}` `{contactId}` ใส่ได้เฉพาะหลัง host ทุกค่าถูก encode ไม่มี user/password ยาวไม่เกิน 1024 ตัวอักษร ว่าง = ปิด ตรวจที่ `packages/shared/src/crm-url.ts` (ใช้ร่วมกันทั้ง API และ Console)
- เวลาเปิด: เมื่อ Agent รับสาย (ค่าเริ่มต้น) หรือเมื่อสายดัง (ถ้าตั้งเมื่อสายดัง การรับสายก็เปิดให้ถ้ายังไม่เคยเปิด)
- server เป็นผู้ประกอบ URL ของสายหนึ่งสาย `POST /api/v1/workspace/agent/crm-screen-pop` `{ interactionId, moment }` ตอบเฉพาะสายของ Agent เองใน tenant เดียวกัน ค่าที่ใส่ผ่านกฎเดียวกับ screen-pop ที่ฝัง: ทีมไม่มีสิทธิ์ `VIEW` ได้แค่ `{interactionId}` ลูกค้าที่คัดค้านหรือมีข้อจำกัดไม่ได้เบอร์ เบอร์ที่ผู้โทรซ่อนเป็นค่าว่าง ถ้า template ใช้เฉพาะ `{phone}`/`{contactId}` เป็นตัวระบุลูกค้าและทุกตัวว่าง จะไม่เปิดและแอปบอก Agent บนหน้าสาย
- ใช้ได้ทั้งเมื่อแอปถือ lease เอง (รู้สายจาก snapshot) และเมื่อ Workspace ถือ lease แล้วแอปเป็นแค่เครื่องเสียง (รู้สายจาก work ของสายที่ดังบนเครื่อง `callWork`) ถ้าเปิด Workspace ด้วยก็เปิด CRM ได้ เพราะ Workspace ไม่มี CRM pop
- ไม่เปิดเมื่อ lease ของ Agent เป็น `embedded` (CRM เด้งเองแล้ว server ตอบ `embedded`)
- main process เรียก route นี้ผ่าน IPC `api` (อยู่ใน allowlist เฉพาะ POST) แล้วเปิดด้วย `shell.openExternal` เฉพาะ URL `https` ที่ origin ตรงกับที่ server บอก (`crm-pop.ts`) และเปิดสายละครั้ง (จำ id ไว้ในหน่วยความจำของแอป รอดการต่อ socket ใหม่ แต่ไม่รอดการปิดแอป)
- ค่าลูกค้าอยู่ใน URL จึงไปถึงเบราว์เซอร์และประวัติของเครื่อง Agent ระบบไม่บันทึก URL ที่ประกอบแล้ว การแก้ template บันทึก audit และอยู่ในประวัติการตั้งค่า (AM6)

## ทดลองบน dev stack (2 ธันวาคม 2569)

บน Mac ใช้ `scripts/sales-demo-stack.mjs` (API ที่พอร์ต 3100 ด้วย `SALES_DEMO_API_PORT`, `DEVICE_HUB=on`, Workspace `VITE_SOFTPHONE_CONTROL=device-hub`) และสายจำลองจาก `scripts/sales-demo-call.mjs --echo`

- login, แนบเครื่องจาก Workspace, SIP ลงทะเบียนกับ FreeSWITCH, Agent เปิดรับสายได้
- สายเข้าคิว 2000 ดังที่แอปและขึ้นที่หน้ากาก รับจากหน้ากาก/จากแอปได้ เสียงไป-กลับ (ส่ง 274 / รับ 264 แพ็กเก็ตใน 6 วินาที ด้วยไมค์จำลองและลูกค้าที่ echo เสียงกลับ)
- ปิดไมค์และวางสายได้ทั้งจากหน้ากากและในแอป Interaction ไป WRAPUP แล้วบันทึกผลได้
- ปิดแอประหว่างว่าง: server เปลี่ยน Agent เป็น BREAK (`voice_device_lost`) และ Workspace แสดงปิดรับสายตาม เปิดแอปใหม่แล้วกลับมาแนบและลงทะเบียน SIP เอง ออกจากแอปแล้ว FreeSWITCH ไม่เหลือการลงทะเบียนค้าง
- หลังแก้ตาม reviewer ทดลองซ้ำอีกหนึ่งสาย: รับในแอป เสียงไป-กลับ (ส่ง 339 / รับ 318 แพ็กเก็ต) ปิดไมค์ วางสาย บันทึกผล

กับดักของ dev stack: FreeSWITCH dev ถาม directory ของ SIP ที่ API พอร์ต 3000 (`xml_curl.conf.xml`) ถ้า API อยู่พอร์ตอื่น การลงทะเบียน SIP จะล้มเหลวจนกว่าจะชี้ใหม่และ `reload mod_xml_curl`

## ยังไม่ทำ

- sign โค้ด, auto-update และช่องทางแจกจ่าย
- โทรออกจากแอปเอง (ยังไม่มีคำสั่งใน Hub โทรออกจาก Workspace)
- ทดลองบนเครื่อง Windows จริง (CI build ตัวติดตั้งและรัน unit test บน `windows-latest`)
- อายุ session ใช้ค่าเดียวกับ `dphone-embedded` (idle 30 นาที, สูงสุด 10 ชั่วโมง) แอปที่เปิดตอนเข้าเครื่องจึงต้อง login ใหม่ทุกวันและหลังเครื่อง sleep เกิน 30 นาที owner ตัดสิน 2 ธันวาคม 2569 ให้ใช้ค่านี้ไปก่อน
- โหมด D-Phone บน Solo: ตั้งแต่ [#1186](https://github.com/Kitti-Nualsalee/dcontact/issues/1186) Workspace ใช้ D-Phone ทุกคนทันทีที่ API เปิด `DEVICE_HUB=on` ไม่ขึ้นกับ `SOLO_SOFTPHONE_CONTROL` ค่านี้มีผลเฉพาะระบบที่ปิด Device Hub
