# D-Phone mobile (Android)

แอป softphone ชนิด `mobile` ตาม [ADR-039](adr/039-dphone-device-hub.md) ติดตามงานที่ [#1108](https://github.com/Kitti-Nualsalee/dcontact/issues/1108)
โค้ดอยู่ที่ `apps/dphone-mobile` (React Native ผ่าน Expo แบบ prebuild) ใช้ device client และ [Device protocol v1](dphone-device-protocol.md) ชุดเดียวกับ [D-Phone desktop](dphone-desktop.md)

## รอบนี้ทำอะไรได้

- ติดตั้งเป็น APK (sideload) บน Android ไม่ผ่าน Play Store
- ตั้งค่าด้วย QR จาก Workspace (แบบ ก ที่ owner ยืนยัน 2 ธันวาคม 2569): แผง "D-Phone ของฉัน" มีปุ่ม "ใช้มือถือเป็นเครื่องรับสาย" ที่แสดง QR
  - QR มีแค่ที่อยู่ API, issuer ของ Keycloak, client id และชื่อผู้ใช้ ไม่มี token หรือรหัสผ่าน
  - แอปแสดงเซิร์ฟเวอร์ บัญชี และ host ของหน้าเข้าสู่ระบบ (ที่จะใส่รหัสผ่าน) ให้ยืนยันก่อนเสมอ เพราะ QR หรือลิงก์ใดก็ชี้ไปที่อื่นได้ ชื่อผู้ใช้ใน QR ห้ามมีช่องว่าง ขึ้นบรรทัด หรืออักขระควบคุม
  - เข้าสู่ระบบด้วยหน้า Keycloak ใน Chrome Custom Tab (PKCE, redirect `app.dcontact.dphone:/oauth`) ชื่อผู้ใช้จาก QR เป็นแค่ `login_hint`
  - ลิงก์ `app.dcontact.dphone://setup?c=<รหัสเดียวกับ QR>` ใช้แทนการสแกนได้ (เช่น emulator ที่ไม่มีกล้อง)
- refresh token และการตั้งค่าเก็บใน `expo-secure-store` (Android Keystore) refresh token แยกต่อ issuer และ client ไม่ส่งไปเซิร์ฟเวอร์อื่น "เปลี่ยนการตั้งค่า" เพิกถอน session เดิมก่อน รหัสเครื่องเก็บแยกต่อเซิร์ฟเวอร์และต่อผู้ใช้
- ชื่อเครื่องใน Workspace เป็น "D-Phone <รุ่นมือถือ>" เพื่อแยกมือถือสองเครื่องของคนเดียวกัน
- ออกจากแอป (กด Home, สลับแอป) ตอนไม่มีสาย แอปปล่อยสายโทรศัพท์และปิดการเชื่อมต่อกับ Hub ระบบจึงเปลี่ยน Agent เป็นไม่พร้อมรับสาย แทนที่จะส่งสายมาที่เครื่องที่รับไม่ได้ เปิดแอปกลับมาแล้วต่อและลงทะเบียนใหม่เอง (Agent กดเปิดรับสายใหม่) สายที่คุยอยู่ไม่ถูกตัด
- ต่อ Hub, ลงทะเบียน SIP, รับ/ปฏิเสธ/วาง/ปิดไมค์ ทั้งในแอปและจากหน้ากากใน Workspace กติกาเดียวกับ desktop (device client ตัวเดียวกัน)
- สายเข้าเครื่องสั่น ระหว่างที่เครื่องแนบกับ Workspace หน้าจอเปิดค้าง

## หน้าตาและเมนู ([#1113](https://github.com/Kitti-Nualsalee/dcontact/issues/1113))

ตามตัวอย่างที่ owner เลือก 3 ธันวาคม 2569: ธีมดำฟ้า (ค่าเริ่มต้น) และฟ้าขาว เมนูล่าง หน้าแรก / แชต / โทรศัพท์ / งาน / ตั้งค่า

- สีของสองธีมอยู่ที่ `src/palette.ts` และ `palette.test.ts` ตรวจว่าตัวอักษรทุกคู่สีผ่าน WCAG AA (4.5:1) ส่วนปุ่มและสวิตช์ผ่าน 3:1
- ธีม ภาษา และการสั่นเก็บในเครื่อง (`src/preferences.ts`)
- หน้าแรกบอกว่าเครื่องนี้รับสายได้หรือยัง พร้อมเหตุผลข้อแรกที่ยังไม่พร้อม สรุปสายวันนี้ที่เครื่องนี้ และสถานะเครื่องพร้อมปุ่มแก้แบบเดิม สถานะพร้อมหรือไม่พร้อมของ Agent ยังเปลี่ยนใน Workspace
- แท็บโทรศัพท์แสดงสายที่เครื่องนี้ดัง (`src/call-log.ts`) ได้แก่ เบอร์และชื่อจาก SIP เวลา ผล และระยะเวลา เก็บล่าสุด 25 สายใน `expo-secure-store` แยกต่อเซิร์ฟเวอร์และผู้ใช้ ประวัตินี้ลบเมื่อออกจากระบบ เปลี่ยนการตั้งค่า หรือกดล้างประวัติในหน้าตั้งค่า เพราะมีเบอร์ลูกค้าอยู่ ตัวเลขบนแท็บคือจำนวนสายที่ไม่ได้รับนับจากครั้งล่าสุดที่เปิดแท็บ
- หน้าสายเข้าและหน้าระหว่างคุยเป็นแบบเต็มจอ มีปุ่มปฏิเสธ/รับสาย ปิดไมค์ และวางสาย
- แชตและงานแสดงหน้าว่างที่บอกว่ายังใช้ใน Workspace
- แป้นตัวเลขระหว่างคุย (DTMF): `react-native-webrtc` ไม่มี DTMF ทาง RTP แอปจึงส่งเป็น SIP INFO และแจ้ง capability `dtmf-info` ใน `hello` ([Device protocol](dphone-device-protocol.md) 1.1) API เห็น capability นี้ของเครื่องที่แนบกับ lease แล้วใส่ `dtmf_type=info` ใน `dial-string` ของ SIP directory FreeSWITCH จึงรับ INFO DTMF ที่ขานั้น ผลที่ลองบน dev 3 ธันวาคม 2569:
  - เปิด `liberal-dtmf` ทั้ง profile `internal`: สายรับไม่ได้ ขา Agent ล้มด้วย `INCOMPATIBLE_DESTINATION` จึงไม่ใช้
  - ตั้ง `rtp_liberal_dtmf` ที่ขา Agent ระหว่างสาย (`uuid_setvar`): FreeSWITCH ยังทิ้ง INFO เพราะตัดสินตอนสร้างขา
  - ทางที่ใช้ (`dtmf_type=info` ใน dial-string): emulator กับ dev stack รับสายได้ปกติ ขา Agent มี `dtmf_type=info` และกด 1, 2, # แล้ว FreeSWITCH log `RECV DTMF` ครบทั้งสามตัว

ยังไม่มีในรอบนี้:


- (ทำแล้วใน #1115) เปลี่ยนสถานะ Agent, งาน, ประวัติ, สรุปผลหลังสาย และลูกค้าของสาย
- แชตภายใน ([#1111](https://github.com/Kitti-Nualsalee/dcontact/issues/1111))

## ลูกค้าของสายจาก Cus360 ([#1115](https://github.com/Kitti-Nualsalee/dcontact/issues/1115))

owner เลือกแบบ ก 10 ธันวาคม 2569: มือถืออ่านได้แค่ลูกค้าที่ผูกกับงานของตัวเอง แบบอ่านอย่างเดียว

- หน้าสายและหน้าสรุปผลแสดงชื่อและบริษัทของลูกค้าที่ผูกกับงานที่ยังอยู่ในมือ (ACTIVE หรือ WRAPUP) อ่านครั้งเดียวต่องาน ไม่เก็บลงเครื่อง และล้างเมื่อไม่มีงาน (`src/customer-api.ts`, `src/use-call-customer.ts`)
- อ่านจาก `GET /api/v1/customer-360/work/:interactionId/customer` พร้อม lease ของมือถือเอง (surface `dphone`) ส่ง lease อื่นมาได้ 403 งานที่จบแล้วได้ 409
- การยืนยันตัวตนกับ Cus360 มาจาก socket ของงานบนมือถือ (`auth:connect` และ `auth:refresh`) แอปไม่เรียก `reauthenticate` ผ่าน HTTP เพราะจะทำให้ binding ที่ socket ถืออยู่เปลี่ยน ถ้าอ่านครั้งแรกได้ 401/409/503 แอปลองอีกครั้งหลัง 3 วินาที
- token ของ client `dphone-mobile` ใช้ได้แค่ route อ่านนี้ ค้นหาลูกค้า ผูก แก้ commands และ `reauthenticate` ทาง HTTP ได้ 403 และคำตอบมี `canLink`/`canEdit` เป็น false เสมอ (`apps/api/src/customer-360-work-mobile.ts`)
- สิทธิ์ดูลูกค้ายังเป็นสิทธิ์ของทีมเหมือน Workspace (VIEW/WORK บน segment) ถ้าทีมไม่มีสิทธิ์ หน้าจอแสดงเหมือนเดิม
- identity binding ของ Agent ผูกกับ client ของ Workspace จึงตรวจกับ client นั้นแทน (`C360_WORK_WORKSPACE_CLIENT_ID` ค่าเริ่ม `agent-desktop`) ส่วน introspection ยังตรวจว่า token มาจาก `dphone-mobile` จริง
- เปิดราย tenant: plan binding ต้องมี entitlement `module_dphone_customer: true` ไม่มีหรือเป็นค่าอื่น = ปิด ถ้าปิด แอปไม่แสดงข้อผิดพลาด
- เกิดกับ API ที่เปิด Cus360 work แล้วเท่านั้น (`KEYCLOAK_C360_CLIENT_ID`/`SECRET`)
- มือถือที่ลงชื่อผ่าน host สาธารณะอีกชื่อ (`KEYCLOAK_ADDITIONAL_ISSUERS` เช่น `phone.secodev.app` บน Solo) ได้ token ที่ issuer ต่างจาก binding ซึ่งเก็บ issuer หลัก จึงตรวจ binding ด้วย issuer หลักแทน (เฉพาะ `dphone-mobile`) ส่วน introspection ของ token นั้นไปที่ Keycloak ภายใน stack (`C360_WORK_KEYCLOAK_BACKCHANNEL_URL=http://keycloak:8080<realm path>`) พร้อม `X-Forwarded-Host` ของ host นั้น เพราะ Keycloak ถือว่า token active เฉพาะใต้ host ที่ออก ถ้าไม่ตั้งค่า token ของ issuer นั้นใช้ Cus360 ไม่ได้

## ยังไม่ได้ทำ (รอบถัดไป)

- รับสายตอนแอปอยู่เบื้องหลังหรือจอล็อก: ต้องมี push (FCM) คู่กับหน้าจอรับสายของ Android (ConnectionService) และ Notification service ฝั่ง server ตาม ADR ข้อ 6 ขั้นนี้ต้องใช้ Firebase project ของ owner
- เลือกลำโพง/หูฟังในแอป (ตอนนี้ใช้เส้นทางเสียงที่ Android เลือก)
- iOS, Play Store และ QR แบบแทนรหัสผ่าน
- redirect แบบ custom scheme: แอปอื่นประกาศ scheme เดียวกันได้ PKCE S256 กันการใช้ code ที่ถูกดัก แต่ก่อนขึ้น Play Store ควรเปลี่ยนเป็น App Links (https ที่ยืนยันโดเมน)
- ตั้ง client `dphone-mobile` ใน realm ของ UAT/Solo

## พัฒนาและ build

แอปอยู่นอก pnpm workspace มี `package-lock.json` ของตัวเอง และต้องใช้ Node 22.13+ (React Native 0.88 / Expo SDK 58) ส่วนอื่นของ repo ยังใช้ Node 20

```bash
cd apps/dphone-mobile
PATH="/opt/homebrew/opt/node@22/bin:$PATH" npm ci
PATH="/opt/homebrew/opt/node@22/bin:$PATH" npm test
DPHONE_ALLOW_INSECURE_LOOPBACK=1 PATH="/opt/homebrew/opt/node@22/bin:$PATH" npx expo prebuild --platform android
cd android && ./gradlew assembleRelease
```

- `android/` สร้างจาก `app.config.ts` ทุกครั้ง ไม่ commit
- APK ที่ได้ sign ด้วย debug key ของ template ใช้ทดสอบเท่านั้น
- `DPHONE_ALLOW_INSECURE_LOOPBACK=1` สร้าง APK ที่ยอม `http://localhost` สำหรับ dev stack ตัวที่ให้ผู้ใช้จริงต้องไม่ตั้ง (https เท่านั้น ไม่มี cleartext)
- Keycloak client: `pnpm infra:identity:dphone-mobile` (`infra:bootstrap` เรียกให้แล้ว)
- CI: workflow `D-Phone mobile` build APK บน ubuntu และเก็บไว้ 14 วัน

## ทดลองบน emulator กับ dev stack

- เปิด dev stack ตาม [dphone-desktop.md](dphone-desktop.md) (`scripts/sales-demo-stack.mjs` กับ `DEVICE_HUB=on`, `VITE_SOFTPHONE_CONTROL=device-hub`)
- `adb reverse tcp:3100 tcp:3100`, `adb reverse tcp:8081 tcp:8081`, `adb reverse tcp:5066 tcp:5066` ให้ emulator ใช้ `localhost` เดียวกับคอม issuer ของ token จึงตรงกับที่ API ตรวจ
- เสียง (UDP) ผ่าน `adb reverse` ไม่ได้ FreeSWITCH dev ประกาศ `external_rtp_ip=127.0.0.1` ซึ่ง emulator ไปไม่ถึง ตอนทดลองต้องตั้งเป็น IP ของคอมในวง LAN ชั่วคราว

## ลองบนมือถือ Android จริง (dev stack บน Mac)

มือถือต่อ Mac ด้วยสาย USB แล้วใช้ `adb reverse` ให้เรียก `localhost` ของ Mac ได้ เหมือน emulator เสียงยังวิ่งผ่าน Wi-Fi มือถือจึงต้องอยู่วงเดียวกับ Mac

1. build APK แบบ dev สำหรับมือถือ arm64 (ได้ `apps/dphone-mobile/D-Phone-dev-arm64.apk` ประมาณ 42 MB ไม่ commit)

   ```bash
   cd apps/dphone-mobile
   DPHONE_ALLOW_INSECURE_LOOPBACK=1 PATH="/opt/homebrew/opt/node@22/bin:$PATH" npx expo prebuild --platform android
   cd android && DPHONE_ALLOW_INSECURE_LOOPBACK=1 PATH="/opt/homebrew/opt/node@22/bin:$PATH" ./gradlew assembleRelease -PreactNativeArchitectures=arm64-v8a
   cp app/build/outputs/apk/release/app-release.apk ../D-Phone-dev-arm64.apk
   ```

2. บนมือถือ: เปิด Developer options (แตะ Build number 7 ครั้ง) → เปิด USB debugging → ต่อสาย USB แล้วกดอนุญาตคอมเครื่องนี้
3. เปิด dev stack (`DEVICE_HUB=on`, `VITE_SOFTPHONE_CONTROL=device-hub`, API พอร์ต 3100) และตั้ง FreeSWITCH dev ชั่วคราว: `external_rtp_ip` เป็น IP ของ Mac ในวง LAN และ directory ชี้ API พอร์ตที่ใช้ แล้ว `reloadxml`, `reload mod_xml_curl`, `sofia profile internal restart` (คืนค่าหลังลองเสร็จ)
4. ติดตั้งและเปิดแอปพร้อมการตั้งค่า:

   ```bash
   node apps/dphone-mobile/scripts/dev-phone.mjs --user agent1000@demo.local
   ```

5. บนมือถือ: ยืนยันการตั้งค่า → เข้าสู่ระบบ → อนุญาตไมโครโฟน แล้วเลือกเครื่องใน Workspace และเปิดรับสาย

ทางเลือก: สแกน QR จาก Workspace ได้เลยแทนข้อ 4 (หลังติดตั้ง APK ด้วย `adb install`) เพราะ QR บน dev ชี้ `localhost` ซึ่ง `adb reverse` ส่งต่อให้ แต่ต้องรัน `adb reverse` ทั้งสามพอร์ตก่อน

## ผลทดลอง (2 ธันวาคม 2569)

บน emulator Android 17 (API 37) ที่สร้างแยกชื่อ `DPhone_Test` กับ dev stack:

- เปิดลิงก์ตั้งค่า แอปแสดงเซิร์ฟเวอร์และบัญชีให้ยืนยัน แล้วเข้าสู่ระบบผ่าน Custom Tab (ชื่อผู้ใช้ขึ้นให้จาก QR)
- Workspace แสดงปุ่มและ QR ในแผง D-Phone ของฉัน และเห็นเครื่อง "D-Phone Android" ชนิดมือถือ
- แนบเครื่องจาก Workspace, SIP ลงทะเบียน, Agent เปิดรับสาย, สายเข้าคิว 2000 ดังที่มือถือ, กดรับบนมือถือ
- เสียงไป-กลับ: FreeSWITCH รับจากมือถือ 583 แพ็กเก็ต ส่งไป 574 แพ็กเก็ต (Opus, MOS 4.49) ด้วยไมค์จำลองของ emulator และลูกค้าที่ echo เสียงกลับ
- วางสายจากหน้ากากใน Workspace ผ่าน Hub แล้วบันทึกผลได้

หลังแก้ตาม reviewer: หน้ายืนยันแสดง host ของหน้าเข้าสู่ระบบ, ชื่อเครื่องมีรุ่นมือถือ, กด Home แล้ว Hub เห็นเครื่องหลุด (LOST) และเปิดกลับมาแล้วต่อใหม่โดยยังเป็นเครื่องที่ใช้งาน

ยังไม่ได้ลอง: สแกน QR ด้วยกล้องจริง (emulator ใช้ลิงก์ตั้งค่าแทน), มือถือจริง และ TalkBack

กับดักที่เจอ: Hermes ไม่มี `crypto.randomUUID` (ใช้ `expo-crypto`), R8 ต้อง keep `org.webrtc`, และตัวแปร `DPHONE_ALLOW_INSECURE_LOOPBACK` ต้องตั้งตอน gradle ด้วยเพราะ bundle JS สร้างตอนนั้น
