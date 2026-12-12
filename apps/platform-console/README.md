# Platform Console

## ฐาน UI และภาษา (#744)

โหลด token จาก `@d-contact/ui` ทุกครั้ง ใช้ base components ของ `@d-contact/ui-react` ในหน้า
login/session และ header โดยคง platform shell, routes และ OIDC เดิมตาม ADR-028/#605

`PlatformLocaleProvider` ครอบ root ตำแหน่งเดียวทั้งก่อน/หลัง login ใช้ `LocaleProvider` และ
formatter กลางโดยไม่เรียก Tenant Navigation/locale-defaults หรือ Keycloak Account API และยังขอ
scope `openid` เท่านั้น ภาษาเลือกจาก `sessionStorage` key `dcontact.platform.locale` (รับเฉพาะ
`th`/`en`) → browser → `th`; storage อ่าน/เขียนไม่ได้ยังเปลี่ยนภาษาใน memory ได้
timezone ของ operator คง `Asia/Bangkok` แยกจาก locale/timezone ของ tenant draft

### ขอบเขต migration (#745)

ทุก production `.ts/.tsx` อยู่ใต้ `i18n:literals` โดยไม่ใช้ blanket ignore ข้อความของ model เก็บเป็น
message keys และแปลตอน render รวม validation, errors, progress/recovery, invitation และ Action history
รหัสหรือสถานะที่ไม่รู้จักใช้ generic localized fallback พร้อม reference เดิม ไม่แสดง raw server title
ข้อมูลผู้ใช้, API codes/IDs และ request payload คงค่าเดิม

controls ที่มี primitive ตรงหน้าที่ใช้ Button, Badge, TextField/SearchField, Select, Checkbox และ Table
จาก `ui-react` ส่วน stepper, progress และ timeline เป็น layout เฉพาะงานตามเดิม
recovery/resend คงเป็น inline region; Escape/ปิดกลับไปยังปุ่มที่เปิด (หรือหัวข้อคำขอเมื่อปุ่มหมดอายุ)
ไม่เพิ่ม modal/แท็บใหม่ใน workflow ที่เดิมไม่มี

สลับภาษาไม่ย้าย focus ออกจากช่องที่กำลังกรอก ไม่ reset draft/review/recovery หรือรัน preview/execute ซ้ำ
เวลาทุกหน้าผ่าน formatter ของ provider: TH ปี พ.ศ., EN en-GB, 24 ชั่วโมงใน Asia/Bangkok
การตรวจ UI migration ไม่แทน browser/token acceptance หรือ deploy gate บน UAT 3 VM ของ #574

## การตรวจสอบ

- `pnpm --filter '@d-contact/platform-console...' build` สร้าง dependencies ก่อนแอป
- `pnpm --filter @d-contact/platform-console i18n:check` ตรวจ catalog TH/EN
- `pnpm --filter @d-contact/platform-console i18n:literals` ตรวจข้อความทุก production file
- `pnpm --filter @d-contact/platform-console lint:css` ตรวจ token ทุก stylesheet ของแอป
- `pnpm --filter @d-contact/platform-console test` ตรวจ model/message keys, locale/storage และ OIDC settings
- `pnpm --filter @d-contact/platform-console test:e2e` ตรวจ TH/EN regression และ foundation ด้วยข้อมูลสังเคราะห์

CI ของ platform รัน browser checks และ Docker build ด้วย dependency graph เดียวกับ workspace
การ deploy และ browser/token acceptance บน UAT 3 VM ยังคงติดตามแยกใน #574

## Trunk และเบอร์ (#1194)

หน้า `/voice-edge` จัดการ trunk ของแต่ละ provider, เบอร์ของ tenant และเพดานสายพร้อมกันบนฐาน voice edge ที่ Kamailio อ่าน
รายละเอียดกติกาอยู่ใน [docs/voice-edge.md](../../docs/voice-edge.md) หน้าแก้ไขเปิดเป็นแผงในหน้าเดียวกัน ไม่ใช้ modal

### ลองบน dev stack

1. สร้างฐาน voice edge แยก แล้วใส่ schema และ role (รหัสผ่านใช้เฉพาะ dev)

   ```bash
   docker exec -i d-contact-dev-postgres-1 psql -U dcontact -d postgres -c "CREATE DATABASE dcontact_voice_edge_dev"
   docker exec -i d-contact-dev-postgres-1 psql -U dcontact -d dcontact_voice_edge_dev < infra/voice-edge/schema.sql
   docker exec -i d-contact-dev-postgres-1 psql -U dcontact -d dcontact_voice_edge_dev -v platform_password=voice_edge_platform < infra/voice-edge/grant-platform.sql
   ```

2. `pnpm infra:identity:platform` สร้าง user ทดสอบ `trunk-operator@platform.local` (platform operator)
   `node scripts/platform-dev-otp.mjs` แสดงรหัสผ่าน, OTP ปัจจุบัน และ setup key สำหรับแอป Authenticator
3. Platform API: ตั้ง `PLATFORM_VOICE_EDGE_DATABASE_URL=postgresql://voice_edge_platform:voice_edge_platform@localhost:5434/dcontact_voice_edge_dev`
   พร้อม env เดิม (`PLATFORM_OIDC_ISSUER`, `PLATFORM_DATABASE_URL`, `PLATFORM_SIP_BASE_DOMAIN`, `PLATFORM_PROVISIONING_ENABLED=true`
   และ `PLATFORM_OPERATOR_ALLOWLIST` เป็น Keycloak subject ของ user ทดสอบ) แล้ว `pnpm --filter @d-contact/platform-api dev`
4. Console: `VITE_KC_ISSUER=http://localhost:8081/realms/dcontact VITE_PLATFORM_API_URL=http://localhost:3010 pnpm --filter @d-contact/platform-console dev`
   เปิด http://localhost:5180 แล้วเลือก **Trunk และเบอร์**
