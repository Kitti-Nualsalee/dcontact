# แชตภายในทีม (#1111)

พนักงานใน tenant เดียวกันคุยกันใน Agent Workspace ได้ทั้ง DM, ห้องทีม และไฟล์แนบ แบบงานอยู่ที่ [docs/plans/internal-team-chat.md](plans/internal-team-chat.md) และหลักการอยู่ใน [ADR-022](adr/022-internal-collaboration.md)

## การเปิดใช้

- เปิดราย tenant ด้วย entitlement `module_collab: true` ถ้าไม่ได้เปิด API ของแชตจะปฏิเสธ และ rail ไม่แสดงไอคอนแชต
- ทุกบัญชีบุคคลที่ active ใน tenant ที่เปิดแล้วใช้ได้ ผู้ที่เข้าทางลิงก์แชตโดยตรงไม่ต้องเช่า work session หรือเปิด softphone
- ไฟล์แนบเปิดเมื่อตั้ง env ครบทั้งสี่ตัว: `S3_BUCKET_COLLAB` (private bucket), `CHAT_CLAMD_HOST` (และ `CHAT_CLAMD_PORT` ค่าเริ่มต้น 3310), `CHAT_MEDIA_ORIGIN` (origin แยกสำหรับดาวน์โหลด, https ยกเว้น localhost) และ `CHAT_MEDIA_SIGNING_KEY` (ยาวอย่างน้อย 32 ตัวอักษร) ถ้าตั้งไม่ครบ ข้อความยังส่งได้แต่แนบไฟล์ไม่ได้ ค่าเชื่อม S3 อ่านจาก env ชุดเดียวกับ object storage ตาม [ADR-029](adr/029-object-storage.md) และต้องตั้งเองอย่างชัดเจน
- event ใช้ topic `dc.collab.events` ซึ่งเพิ่มใน bootstrap ของ Dev และ Solo แล้ว environment ที่สร้าง Redpanda ไว้ก่อนต้องสร้าง topic เอง (`rpk topic create dc.collab.events`) ไม่อย่างนั้น WebSocket ไม่ได้สัญญาณ และหน้าจอใช้ polling แทน

## API

ทุก route อยู่ใต้ `api/v1/internal-chat` ต้อง login ด้วย SSO ของ Workspace และตรวจ tenant กับสมาชิกทั้งใน API และ RLS

- สมุดรายชื่อ: `POST people/search` (คำค้นใน body ไม่เกิน 100 ตัวอักษร)
- DM: `GET conversations`, `GET|POST conversations/:peerId`, `POST conversations/:peerId/read`
- ห้องทีม: `GET teams`, `GET|POST teams/:teamId`, `POST teams/:teamId/read` ห้องละหนึ่งทีมที่ active ตามสมาชิกปัจจุบัน คนที่ย้ายออกเสียสิทธิ์ทั้ง REST, WebSocket และไฟล์
- ตัวนับ: `GET unread`
- ไฟล์: `POST attachments/:kind/:scope` อัปโหลด, `GET attachments/:id/grant` ออก URL ลงลายเซ็นอายุ 5 นาทีผูกกับบัญชีผู้ขอ, `GET attachments/:id/download` บน `CHAT_MEDIA_ORIGIN` ตรวจ grant ตัวตน สมาชิก และผลสแกนซ้ำก่อนส่งไฟล์
- realtime: WebSocket `/api/v1/internal-chat/socket` ยืนยันตัวตนด้วย access token ในข้อความแรก ส่งเฉพาะสัญญาณให้ client อ่านข้อมูลผ่าน REST เมื่อ reconnect ซิงก์ใหม่จาก cursor เดิม

## กติกาข้อความและไฟล์

- ข้อความยาวไม่เกิน 4,000 ตัวอักษร ประวัติหน้าละ 50 รายการ การส่งซ้ำด้วยรหัสข้อความเดิมได้ข้อความเดียว การอ่านเดินหน้าอย่างเดียว
- ไฟล์ไม่เกิน 20 MB และ 5 ไฟล์ต่อข้อความ ตรวจชนิดจากเนื้อไฟล์ จำกัดพื้นที่รวมตาม `quota_collab_storage_gb` ของ tenant (เกินตอบ 409 `CHAT_STORAGE_QUOTA`)
- ไฟล์อยู่ในสถานะรอสแกนจน ClamAV ตอบผลที่ชัดเจน สแกนไม่ผ่านหรือ scanner ล้มจะดาวน์โหลดไม่ได้
- ข้อความ ไฟล์ และ audit การอัปโหลด/ดาวน์โหลดเก็บ 180 วัน งาน `internal_chat.retention` ลบข้อมูลที่หมดอายุและ object ที่อัปโหลดค้างโดยลองซ้ำได้
- ข้อมูลแชตไม่เข้า customer interactions, router capacity หรือรายงาน AHT/SLA

## ยังไม่มี

- ปุ่มโทรหาพนักงานจากสมุดรายชื่อ (#1112)
- ClamAV, private bucket และ media origin บน Solo: ยังไม่เพิ่มใน compose ของ Solo ต้องเตรียมก่อนเปิดไฟล์แนบบน UAT
- Consult, Broadcast, compliance export และสะพานไปแอปภายนอก ตามระยะถัดไปของ ADR-022
