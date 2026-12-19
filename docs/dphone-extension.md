# D-Phone แบบ Chrome extension ใน Device Hub

ติดตามงานที่ [#1186](https://github.com/Kitti-Nualsalee/dcontact/issues/1186) ขั้น 6.1 ตาม [ADR-039](adr/039-dphone-device-hub.md) และ [ADR-041](adr/041-workspace-single-shell.md)
โค้ดอยู่ใน `apps/workspace/src/dphone-extension` ส่วนที่ใช้ร่วมกับแอปบนคอม (SIP, เสียง, ความพร้อม) อยู่ใน `packages/dphone-web`

extension เป็นเครื่องชนิด `chrome-extension` ในรายการเดียวกับแอปบนคอมและมือถือ มันเข้าสู่ระบบเอง ต่อ Hub เอง และขอ SIP credential ผ่าน Hub
หน้า Workspace จึงรีโหลดได้โดยสายไม่หลุด แต่แท็บ D-Phone ต้องเปิดไว้ ถ้าปิดแท็บสายจะหลุด (Chrome ถามก่อนปิดระหว่างมีสาย)

## Workspace เลือกตัวควบคุมอย่างไร

Workspace ถาม API ตอนเปิดหน้า ถ้าเปิด Device Hub จะใช้ตัวควบคุมของ Hub เสมอ ไม่ว่า build ด้วย `VITE_SOFTPHONE_CONTROL` ค่าใด ค่านี้เหลือสำหรับระบบที่ปิด Hub (`external-simulator` เป็นตัวจำลองสำหรับ dev จึงคงเดิม)
ตัดสินครั้งเดียวต่อการเปิดหน้า เพราะเปลี่ยนระหว่างทางจะเปลี่ยนโทรศัพท์ของสายที่คุยอยู่ ถ้า API ตอบไม่ได้ หน้าจะแสดงว่ากำลังเตรียมโทรศัพท์และถามใหม่ทุก 2 วินาที

## สองแบบของ build

| แบบ | เมื่อไร | ต่างกันอย่างไร |
| --- | --- | --- |
| Device Hub | ตั้ง `D_PHONE_API_URL` และ `D_PHONE_OIDC_ISSUER` ตอน build | เป็นเครื่องใน Hub ไม่มีหน้าเว็บใดต่อ extension ได้ |
| เดิม ([ADR-037](adr/037-external-softphone-control.md)) | ไม่ตั้งทั้งสองค่า | Workspace ส่ง credential และคำสั่งผ่าน Chrome port สำหรับระบบที่ไม่เปิด Device Hub |

```sh
D_PHONE_API_URL=https://<host ของ API> \
D_PHONE_OIDC_ISSUER=https://<host ของ Keycloak>/realms/dcontact \
pnpm dphone:extension:build
```

เปิด `chrome://extensions` เปิด Developer mode แล้ว **Load unpacked** ที่ `apps/workspace/dist-dphone-extension`

Keycloak ต้องมี client `dphone-extension` ก่อน: `pnpm infra:identity:dphone-extension` (รันซ้ำได้)

## การเข้าสู่ระบบ

- Authorization Code + PKCE S256 ผ่าน `chrome.identity` ไม่รับ token จาก Workspace
- ID ของ extension คงที่ทุกเครื่อง (`cfcojcndihdelcinklfnpneennghhcjl`) เพราะ manifest มี public key ฝั่ง private ทิ้งไปแล้ว ที่อยู่ที่ Keycloak ส่งกลับจึงมีค่าเดียว ถ้าขึ้น Chrome Web Store หรือแจกเป็น `.crx` ที่ลงชื่อเองผ่าน policy ขององค์กร จะได้ ID ใหม่ ต้องแก้ key กับ script ของ Keycloak พร้อมกัน
- token อยู่ใน `chrome.storage.session` คือในหน่วยความจำของ Chrome ไม่ลงดิสก์ ปิด Chrome แล้วหาย
- ถ้าเบราว์เซอร์มี SSO อยู่แล้ว extension เข้าเองโดยไม่แสดงหน้า login ถ้าผู้ใช้ใน SSO เป็นคนอื่น จะไม่สลับผู้ใช้ให้เอง
- session หมดระหว่างสาย: สายไม่ถูกตัด และลองต่ออายุใหม่ทุก 30 วินาที
- อายุ session เท่ากับเครื่องอื่น (idle 30 นาที สูงสุด 10 ชั่วโมง)
- ออกจากระบบใน D-Phone เพิกถอน refresh token ของ extension แต่ไม่ออกจาก Workspace และ extension จำไว้ (ไม่มี token) จึงไม่เข้าเองจนกว่าผู้ใช้จะกดเข้าสู่ระบบ
- หน้าจออ่าน role `agent` จาก token เพื่อเลือกข้อความเท่านั้น สิทธิ์จริงตัดสินที่ server

## แท็บที่อยู่เบื้องหลัง

Chrome ลด timer ของแท็บที่ซ่อนเกิน 5 นาทีเหลือนาทีละครั้ง ขณะที่ Hub ตัดเครื่องที่เงียบเกิน 45 วินาที วัดจริงแล้ว heartbeat ห่าง 52 วินาที
timer ตั้งแต่ 1 วินาทีขึ้นไปจึงเดินใน Web Worker (`background-timers.ts`) ซึ่ง Chrome ไม่ลด วัดซ้ำแล้วตรงเวลา และแท็บนี้ขอไม่ให้ Chrome ทิ้งเพื่อประหยัดหน่วยความจำ ถ้า worker ใช้ไม่ได้ หน้าจะกลับไปใช้ timer ของตัวเอง
เปิดแท็บ D-Phone ที่สองแล้ว แท็บนั้นจะรอและรับช่วงต่อเมื่อแท็บแรกปิด

## ตรวจ

```sh
pnpm --filter @d-contact/workspace test        # session, manifest, timer
pnpm --filter @d-contact/device-protocol test  # contract ของ client ที่ทุกเครื่องใช้
pnpm dphone:extension:acceptance               # extension ที่ build แล้วใน Chrome จริง กับ Hub และ Keycloak จำลอง
```

acceptance รัน contract ชุดเดียวกับเครื่องอื่น ยกเว้นข้อที่ต้องมีสาย SIP ตรวจว่าไม่มี token บนดิสก์ และเปิด build แบบเดิมหนึ่งครั้ง

ทดลองกับ Keycloak 26.7.5 จริงจาก realm dev (18 ธันวาคม 2569): login, เข้าเองจาก SSO โดยไม่มีหน้าต่าง, หมุน refresh token และเพิกถอนตอนออก ผ่านทั้งหมด

ทดลองสายจริงบน Solo (18 ธันวาคม 2569) ด้วย build ที่ชี้ไปที่ Solo:

- extension เข้าเองจาก SSO ของ Chrome ลงทะเบียน SIP และ Workspace เลือกเครื่อง `chrome-extension` เป็นเครื่องรับสายเอง
- รับและวางสายจาก Workspace ได้ ลูกค้าวางเองก็ได้ ทั้งสองแบบเข้าสรุปผลแล้วงานจบตามปกติ
- ระหว่างแท็บ D-Phone อยู่เบื้องหลัง 7.5 นาที เครื่องส่ง heartbeat ถึง Hub ทุก 15 วินาที ไม่หลุดจาก Hub และ SIP ลงทะเบียนอยู่ตลอด สายหลังจากนั้นยังดังที่ Chrome
- เสียงชัดทั้งสองทาง ผู้ทดลองฟังที่แท็บ D-Phone และเสียงจากไมค์ไปถึงฝั่งลูกค้า

build ที่ใช้ทดลองบน Solo:

```sh
D_PHONE_API_URL=https://dcontact-solo-uat.osd.co.th \
D_PHONE_OIDC_ISSUER=https://dcontact-solo-uat.osd.co.th/auth/realms/dcontact \
pnpm dphone:extension:build
```

## ยังไม่ทำ

- ช่องทางแจก extension ให้ผู้ใช้ (Chrome Web Store หรือ policy ขององค์กร)
- เครื่องที่มีหลายเครือข่าย (VPN) แอปบนคอมจำกัดให้ WebRTC ใช้เครือข่ายหลักได้ แต่ extension ต้องขอสิทธิ์ `privacy` เพิ่ม จึงยังไม่จำกัด
