# D-Phone mobile (Android)

แอป softphone ชนิด `mobile` ตาม [ADR-039](adr/039-dphone-device-hub.md) ติดตามงานที่ [#1108](https://github.com/Kitti-Nualsalee/dcontact/issues/1108)
โค้ดอยู่ที่ `apps/dphone-mobile` (React Native ผ่าน Expo แบบ prebuild) ใช้ device client และ [Device protocol v1](dphone-device-protocol.md) ชุดเดียวกับ [D-Phone desktop](dphone-desktop.md)

## รอบนี้ทำอะไรได้

- ติดตั้งเป็น APK (sideload) บน Android ไม่ผ่าน Play Store
- ตั้งค่าด้วย QR จาก Workspace (แบบ ก ที่ owner ยืนยัน 2 ธันวาคม 2569): แผง "D-Phone ของฉัน" มีปุ่ม "ใช้มือถือเป็นเครื่องรับสาย" ที่แสดง QR
  - QR มีแค่ที่อยู่ API, issuer ของ Keycloak, client id และชื่อผู้ใช้ ไม่มี token หรือรหัสผ่าน
  - แอปแสดงชื่อเซิร์ฟเวอร์และบัญชีให้ยืนยันก่อนเสมอ เพราะ QR ใดก็ชี้ไปที่อื่นได้
  - เข้าสู่ระบบด้วยหน้า Keycloak ใน Chrome Custom Tab (PKCE, redirect `app.dcontact.dphone:/oauth`) ชื่อผู้ใช้จาก QR เป็นแค่ `login_hint`
  - ลิงก์ `app.dcontact.dphone://setup?c=<รหัสเดียวกับ QR>` ใช้แทนการสแกนได้ (เช่น emulator ที่ไม่มีกล้อง)
- refresh token และการตั้งค่าเก็บใน `expo-secure-store` (Android Keystore) รหัสเครื่องเก็บแยกต่อเซิร์ฟเวอร์และต่อผู้ใช้
- ต่อ Hub, ลงทะเบียน SIP, รับ/ปฏิเสธ/วาง/ปิดไมค์ ทั้งในแอปและจากหน้ากากใน Workspace กติกาเดียวกับ desktop (device client ตัวเดียวกัน)
- สายเข้าเครื่องสั่น ระหว่างที่เครื่องแนบกับ Workspace หน้าจอเปิดค้าง

## ยังไม่ได้ทำ (รอบถัดไป)

- รับสายตอนแอปอยู่เบื้องหลังหรือจอล็อก: ต้องมี push (FCM) คู่กับหน้าจอรับสายของ Android (ConnectionService) และ Notification service ฝั่ง server ตาม ADR ข้อ 6 ขั้นนี้ต้องใช้ Firebase project ของ owner
- เลือกลำโพง/หูฟังในแอป (ตอนนี้ใช้เส้นทางเสียงที่ Android เลือก)
- iOS, Play Store และ QR แบบแทนรหัสผ่าน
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

## ผลทดลอง (2 ธันวาคม 2569)

บน emulator Android 17 (API 37) ที่สร้างแยกชื่อ `DPhone_Test` กับ dev stack:

- เปิดลิงก์ตั้งค่า แอปแสดงเซิร์ฟเวอร์และบัญชีให้ยืนยัน แล้วเข้าสู่ระบบผ่าน Custom Tab (ชื่อผู้ใช้ขึ้นให้จาก QR)
- Workspace แสดงปุ่มและ QR ในแผง D-Phone ของฉัน และเห็นเครื่อง "D-Phone Android" ชนิดมือถือ
- แนบเครื่องจาก Workspace, SIP ลงทะเบียน, Agent เปิดรับสาย, สายเข้าคิว 2000 ดังที่มือถือ, กดรับบนมือถือ
- เสียงไป-กลับ: FreeSWITCH รับจากมือถือ 583 แพ็กเก็ต ส่งไป 574 แพ็กเก็ต (Opus, MOS 4.49) ด้วยไมค์จำลองของ emulator และลูกค้าที่ echo เสียงกลับ
- วางสายจากหน้ากากใน Workspace ผ่าน Hub แล้วบันทึกผลได้

ยังไม่ได้ลอง: สแกน QR ด้วยกล้องจริง (emulator ใช้ลิงก์ตั้งค่าแทน) และมือถือจริง

กับดักที่เจอ: Hermes ไม่มี `crypto.randomUUID` (ใช้ `expo-crypto`), R8 ต้อง keep `org.webrtc`, และตัวแปร `DPHONE_ALLOW_INSECURE_LOOPBACK` ต้องตั้งตอน gradle ด้วยเพราะ bundle JS สร้างตอนนั้น
