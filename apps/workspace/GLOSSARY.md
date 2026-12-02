# คำศัพท์ Workspace

## External softphone

แอปโทรศัพท์ที่รับผิดชอบการรับส่งเสียงและการเชื่อมต่อสายแยกจาก Workspace เช่น desktop app หรือ browser extension

## Softphone control

ส่วนที่ผู้ใช้ส่งคำสั่งควบคุมโทรศัพท์และดูสถานะสาย โดยไม่เป็นเจ้าของเสียงของสายเอง

## Control simulator

ตัวจำลองสำหรับทดลองปุ่มและลำดับสถานะของ Softphone control โดยไม่รับส่งเสียงและไม่สร้างงานหรือประวัติการโทรจริง

## Device Hub

ส่วนของ server ที่ External softphone ต่อค้างไว้ รับคำสั่งจาก Softphone control แล้วส่งต่อให้เครื่อง และรายงานสถานะเครื่องกลับ ตาม ADR-039

## เครื่องเสียงที่ใช้งาน

External softphone หนึ่งเครื่องที่แนบกับ Work Session Lease และถือเสียงของสาย มีได้ไม่เกินหนึ่งเครื่องต่อ lease
