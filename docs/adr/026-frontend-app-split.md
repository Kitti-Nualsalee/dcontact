# ADR 026: แบ่งแอปหน้าจอตาม "งานที่มีชีวิต" ไม่ใช่ตามบทบาท

- **สถานะ:** Accepted
- **วันที่:** 2026-08-14

> **อัปเดต (2026-12-02):** [ADR-039](039-dphone-device-hub.md) แก้สามข้อ —
> ข้อ 2: lease ยังมีหนึ่งอันต่อ agent ต่อ tenant แต่แนบเครื่องเสียงที่ใช้งานได้หนึ่งเครื่อง
> และแอปมือถือของ D-Phone ถือ lease เองได้ ·
> ข้อ 7: client แบบ native ตัวแรกคือแอป softphone D-Phone ส่วน Workspace ยังเป็น web app ·
> ข้อ 8: Agent รับสายบนมือถือได้ผ่านแอป D-Phone ส่วนมือถือของหัวหน้ายังเป็น PWA ตามเดิม

> **อัปเดต (2026-09-25):** ข้อ 2 เปลี่ยนตัวบังคับ "จุดรับงานเดียว" จาก leader election ในเบราว์เซอร์เป็น
> work-session lease ฝั่ง server ครอบทุก surface รวม dphone ที่ถูกฝังคนละ origin
> ตาม [E1.3 #459](https://github.com/Kitti-Nualsalee/dcontact/issues/459) (Phase Contract [#464](https://github.com/Kitti-Nualsalee/dcontact/issues/464))
> — implementation ใน E1.9 #483

> **อัปเดต (2026-09-05):** ข้อ 8 ถูกจำกัดขอบเขตลงสำหรับ Inbound Voice Phase 2 Pilot —
> จอแคบ/มือถือเป็น **read-only** และ acknowledgement/approval เลื่อนไปหลัง Pilot
> ตาม [#48](https://github.com/Kitti-Nualsalee/dcontact/issues/48) และ
> [สเปก #50](https://github.com/Kitti-Nualsalee/dcontact/issues/50) ซึ่งระบุไว้ใน Out of scope
> เจตนาของข้อ 8 (มือถือของหัวหน้าเป็น PWA ไม่ใช่ native และไม่รับสายบนมือถือ) ไม่เปลี่ยน
> การตัดสินใจข้ออื่นใน ADR นี้ไม่เปลี่ยน

## บริบท

mockup ทั้งหมดวันนี้เป็น shell เดียวที่มี 15 พื้นที่บน rail ตั้งแต่กล่องงานของเอเจนต์
ไปจนถึงการตั้งค่า tenant และใบเสร็จ — เหมาะกับการออกแบบ แต่ถ้าปล่อยให้กลายเป็นโครงของโค้ดจริง
เราจะได้แอปเดียวที่ **แก้หน้ารายงานแล้วต้องรีโหลดจอของคนที่กำลังคุยสายอยู่ 40 คน**

โค้ดโครงร่างเดิม (`apps/agent-desktop` + softphone SIP.js) ถูกลบทิ้งเมื่อ 2026-08-14 ระหว่างออกแบบ
จึงเป็นจังหวะที่ตัดสินเรื่องนี้ได้โดยไม่มีหนี้ต้องย้าย

แรงกดดันสามอย่างที่ทำให้ต้องตัดสินตอนนี้ ไม่ใช่ตอนเริ่มเขียนโค้ด:

1. **จังหวะ deploy ไม่เท่ากัน** — หน้าตั้งค่า/รายงานแก้ทุกสัปดาห์ หน้าทำงานควรแก้ให้น้อยและมีพิธีกรรม
2. **presence ต้องมีแหล่งเดียว** ([ADR-022](022-internal-collaboration.md)) — ถ้าหลายหน้าจอต่อ WS
   ด้วย identity เดียวกัน เอเจนต์คนเดียวจะได้ routing offer หลายที่และสถานะขัดกันเอง
3. **ขนาด bundle** — workspace คือแอปที่เปิดค้าง 8 ชั่วโมง ไม่ควรลาก grid ของ WFM,
   chart ของ analytics และ flow editor ติดไปด้วย

## การตัดสินใจ

1. **แบ่งเป็นสองแอป ไม่ใช่สาม และเส้นแบ่งคือ "ต้องมีงานอยู่ในมือหรือไม่"**

   | แอป              | มีอะไร                                                                                                                                                                                                                 | เหตุผลที่อยู่ด้วยกัน                                                                                                                |
   | ---------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
   | `apps/workspace` | กล่องงาน · softphone · consult/chat ([ADR-022](022-internal-collaboration.md)) · แผง case/journey/assist · wrap-up · **หน้าสดของหัวหน้า**: team pulse, live interactions, monitor/whisper/barge, queue control, alerts | ทุกอย่างต้องการ _session ที่มีชีวิต_ — WebRTC, WS, presence, สถานะที่หายไม่ได้ · monitor/whisper ใช้ media stack ตัวเดียวกับสายปกติ |
   | `apps/console`   | routing/flows · people · integrations · WFM setup · QM forms/plans/สอบทาน · campaigns · journeys · reports/analytics · admin/licensing                                                                                 | เป็น CRUD + ตาราง หนักแต่รีเฟรชแล้วไม่มีอะไรพัง · deploy บ่อยได้โดยไม่แตะคนที่กำลังคุยสาย                                           |

   **ห้ามแบ่งตามบทบาท** — หัวหน้าก็รับสาย, team lead ทำทั้งสองอย่าง, ผู้ประเมิน QM หลายคนเป็นเอเจนต์ด้วย
   แบ่งตามบทบาทแปลว่าต้องมีสองแอปที่ทั้งคู่ต้องมี WebRTC + WS + presence ครบ — ทำส่วนที่ยากที่สุดซ้ำสองรอบ
   บทบาทเป็นตัวกำหนด **เมนูที่เห็น** ผ่าน entitlement/permission ([ADR-009](009-plan-entitlement-licensing.md)) ไม่ใช่ตัวกำหนดแอป

   เกณฑ์ตัดสินเวลามีหน้าใหม่: _ถ้าคนกดต้องกดระหว่างเหตุการณ์กำลังเกิด → workspace ·
   ถ้ากดหลังเหตุการณ์จบแล้ว → console_ (wallboard สด/queue control อยู่ workspace,
   รายงานย้อนหลังของคิวเดียวกันอยู่ console)

2. **จุดรับงานมีได้ที่เดียวต่อ agent ต่อ tenant บังคับด้วย work-session lease ฝั่ง server**
   _(แก้ไข 2026-09-25 ตาม [E1.3 #459](https://github.com/Kitti-Nualsalee/dcontact/issues/459) — เดิมบังคับด้วย leader election ในเบราว์เซอร์)_
   จุดรับงานครอบทุก surface: Workspace, `/dphone` และ dphone ที่ฝังในระบบอื่น (คนละ origin)
   - server ออก lease ได้ 1 อันต่อ agent ต่อ tenant (`POST /api/v1/me/work-session`, ซ้อนได้ 409 พร้อมผู้ถือ)
     อายุ 60 วินาที ต่ออายุด้วย heartbeat ทุก 20 วินาทีทาง `/api/v1/workspace-session`
     และ**ไม่หมดอายุระหว่างมีสายหรือ wrap-up** — หลุดตอนว่างปล่อยเมื่อครบ 60 วินาทีแล้ว presence เป็นไม่พร้อม
   - **แก้ไข 2026-12-25 ([#1359](https://github.com/Kitti-Nualsalee/dcontact/issues/1359)):** lease ที่หมดอายุขณะ API หยุด
     ยังนับว่ามีผู้ถือใน 90 วินาทีแรกหลัง API เริ่ม (หมดอายุมาไม่เกิน 2 นาที และหน้านั้นยังไม่เคยกลับมา)
     ระหว่างนั้นย้ายไปที่อื่นได้ด้วย takeover ตามปกติ ฝั่งหน้าจอรอเซิร์ฟเวอร์ต่ออีก 60 วินาทีหลังหมดอายุขณะออฟไลน์
     ข้อแลกเปลี่ยน: หน้าที่หายไปจริงระหว่าง API หยุด ยังเป็นพร้อมรับงานได้นานสุดราว 105 วินาทีหลัง API เริ่ม
   - เฉพาะผู้ถือ lease ที่ต่อ WS ของ routing รับ offer และ register SIP ได้; ที่อื่นดูได้อย่างเดียว
   - "ย้ายมาที่นี่" = takeover ที่ต้องยืนยัน (`expectedLeaseId`) **ห้ามระหว่างมีงาน**; ที่เดิมได้ `lease.revoked`
     และ offer ที่รอกดรับถูกส่งกลับเข้าคิว ทุกการย้ายเขียน audit
   - leader election ในเบราว์เซอร์ (`BroadcastChannel` + `localStorage`) ยังเก็บไว้ แต่เป็นแค่การลดภาระ
     ภายใน origin เดียว **ไม่ใช่ตัวบังคับความถูกต้อง** — ข้าม origin (dphone ที่ถูกฝัง) เบราว์เซอร์มองไม่เห็นกัน
   - ~~เปิดใช้ต่อ tenant ด้วย flag `workSession.lease.enforced` (ค่าเริ่มต้นปิด)~~ — **แก้ไข 2026-10-01 (#582/#583):**
     บังคับทุก tenant ไม่มี flag แล้ว เพราะตั้งแต่ E1.10 SIP credential ออกให้เฉพาะผู้ถือ lease
     (ยกเว้นสาย Phone ของ D-Phone ตาม [ADR-040](040-phone-number-approval.md) ซึ่งไม่รับงานลูกค้า)
   ถ้าไม่ทำ: เปิดสองที่ = ack countdown เดินสองอัน, งานเดียวถูกกดรับสองที่, presence กระพริบ
   `apps/console` **ห้ามต่อ WS ของ routing เลย** ต่อได้แค่ช่องอ่านอย่างเดียว (แดชบอร์ด/แจ้งเตือน)

3. **console เปิดเป็นแท็บใหม่เสมอ ห้าม navigate ทับ workspace**
   ลิงก์ข้ามแอปทุกจุดต้องพกบริบทไปด้วย (`?case=CS-4821`, `?interaction=…`, `?journey=…`)
   ไม่ใช่เปิดหน้าเปล่าแล้วให้คนไปค้นเอง — เพราะคนกดคือคนที่กำลังคุยกับลูกค้าอยู่

4. **SSO เงียบข้ามแอป** — สองแอปอยู่คนละ subdomain แต่ session เดียวผ่าน Keycloak ([ADR-004](004-keycloak-iam.md))
   token หมดอายุระหว่างคุยสายต้อง refresh เงียบ ๆ **ห้าม redirect ไปหน้า login ระหว่างมี interaction ในมือ**
   ถ้า refresh ไม่สำเร็จจริง ๆ ให้เตือนบนจอและกันไม่ให้รับงานใหม่ แทนการเด้งออกทันที

5. **การอัปเดตเวอร์ชันต้องรอจังหวะของคน ไม่ใช่จังหวะของ deploy**
   workspace เช็ก build version กับ API แล้วขึ้นแถบ "มีเวอร์ชันใหม่ · รีโหลดเมื่อว่าง"
   บังคับรีโหลดได้เฉพาะตอนไม่มีงานในมือและไม่อยู่ใน wrap-up
   console รีโหลดเองได้ทันที
   หมายเหตุ (#1184 U4.1, 13 ธันวาคม 2569): workspace ตรวจเวอร์ชันจาก `index.html` ของตัวเองแทนการถาม API
   โดยเทียบชื่อไฟล์ entry ที่มี hash ของ build กับไฟล์ที่หน้านี้โหลดอยู่ จึงไม่ต้องเพิ่ม endpoint หรือ build argument
   และไม่บังคับรีโหลด แถบขึ้นเฉพาะตอนไม่มีงานในมือ

6. **UI ร่วมกันที่ `packages/ui` ห้าม fork component**
   design token/สี/ปุ่ม/ตาราง/สถานะช่องทาง มาจากที่เดียว (วันนี้คือ `mockups/assets/app.css` ฉบับร่าง)
   ถ้าไม่มีแพ็กเกจนี้ตั้งแต่วันแรก สองแอปจะดริฟต์ภายในสามเดือน

7. **เบราว์เซอร์ก่อน desktop shell ทีหลัง — และ shell ต้องไม่ fork UI**
   เหตุที่ _บังคับ_ ให้มี native shell มีจริงแต่อยู่ปลายทางทั้งนั้น: บันทึกหน้าจอของ QM
   (Q6+ ตาม [ADR-010](010-quality-management.md) ระบุเองว่าต้องมี client ฝั่งเอเจนต์) ·
   ควบคุมสายจากปุ่มบนหูฟัง (HID) · hotkey ตอนแอปไม่ได้โฟกัส · บังคับเวอร์ชันบนเครื่องลูกค้า
   ถ้าเริ่มที่ Electron วันนี้ เราจะได้ปัญหา distribution/auto-update/AV false-positive
   มาแลกกับฟีเจอร์ที่ยังไม่ได้ทำ — shell เมื่อมาต้องเป็นเปลือกบางที่โหลด UI ตัวเดียวกัน

8. **มือถือของหัวหน้า = PWA ไม่ใช่ native** — ดูตัวเลข อนุมัติคำขอ รับแจ้งเตือน เท่านั้น
   ไม่มีการรับสายบนมือถือใน v1

   > **ขอบเขตจริงของ Phase 2 Pilot (2026-09-05):** ทำเฉพาะ _ดูตัวเลข_ — จอแคบเป็น read-only
   > และซ่อน mutation controls ทั้งหมด รวมถึงการกดรับทราบ alert
   > _อนุมัติคำขอ_ กับ _รับแจ้งเตือน_ ยังเป็นเป้าหมายของ PWA แต่เป็นงานหลัง Pilot
   > เหตุผลคือ mutation ของหัวหน้าต้องผ่าน PENDING → authoritative event, team scope ที่ server
   > เป็นเจ้าของ และ reason/audit ครบ ([#48](https://github.com/Kitti-Nualsalee/dcontact/issues/48))
   > ซึ่ง Pilot เลือกพิสูจน์บน desktop ก่อน

9. **mockup ยังเป็น shell เดียวต่อไป** — มันคือเครื่องมือออกแบบและ demo การเดินเรื่อง
   แต่เอกสารต้องบอกเส้นแบ่งไว้ (ตารางข้อ 1) เพื่อไม่ให้ใครอ่าน rail แล้วเข้าใจว่าเป็นแอปเดียว

## ผลที่ตามมา

### Embedded owner ที่อยู่รอดเมื่อ CRM reload

แก้ไขตามคำยืนยัน [#464](https://github.com/Kitti-Nualsalee/dcontact/issues/464#issuecomment-6197415407)
และสเปก [#689](https://github.com/Kitti-Nualsalee/dcontact/issues/689): embedded dphone ใช้หน้าต่าง
top-level บน dphone origin ที่ agent เปิดด้วย user gesture เป็นเจ้าของ auth, SIP/WebRTC, audio,
routing WS, lease และ activity outbox ส่วน iframe เป็น controller ของ CRM โดยคง public postMessage v1
การ reload CRM ทำลาย controller แต่ไม่ทำลายเจ้าของสาย; reattach ตรวจ exact origin/source,
tenant/hostOrigin, nonce ของ document และ policy สดจาก server ก่อนรับคำสั่งหรือส่งข้อมูลกลับ

refresh token เก็บใน sessionStorage ของหน้าต่าง owner แยก namespace ตาม tenant/hostOrigin;
access token อยู่ใน memory ไม่มี token ผ่าน controller หรือ CRM และไม่ย้าย token จาก iframe รุ่นเดิม
ผู้ใช้ต้องจบงานเดิมก่อนเปลี่ยนรุ่นแล้ว login ใหม่ ต้นทุนคือผู้ใช้ต้องเปิดหน้าต่าง dphone ค้างไว้
การปิด/reload หน้าต่าง owner หรือ browser crash อยู่นอกการรับประกันของการ reload CRM

ข้อนี้ไม่เปลี่ยน `/dphone?remote=…` ของ D1 ซึ่งยังเป็น controller ของ Workspace ที่ถือสายอยู่
server-side work-session lease ยังคงเป็นผู้บังคับจุดรับงานเดียวทุก surface

- `README.md` เปลี่ยนจาก `apps/agent-desktop` เป็น **`apps/workspace` + `apps/console`** และเพิ่ม `packages/ui`
- งานแรกของเฟส 1 ฝั่ง frontend ไม่ใช่หน้าจอ แต่คือ **leader election + สัญญา WS เส้นเดียว** —
  ทำทีหลังแปลว่าต้องรื้อทุกหน้าที่ subscribe ไปแล้ว
- ต้องมี endpoint `GET /api/v1/version` (หรือ header) ให้ workspace เทียบ build ของตัวเอง
- [iam-architecture.md](../iam-architecture.md): เพิ่มข้อกำหนด silent refresh + กติกา
  "ห้าม redirect login ระหว่างถืองาน"
- entitlement ไม่เปลี่ยนรูปแบบ — สิทธิ์ยังคุมเมนู ไม่ใช่คุมแอป ([licensing.md](../licensing.md))
- QM screen recording ยังอยู่ Q6+ เหมือนเดิม แต่ตอนถึงเวลาจะเป็น **shell ห่อ workspace** ไม่ใช่แอปที่สาม

## ทางเลือกที่ไม่เอา

| ทางเลือก                                 | เหตุผลที่ไม่เอา                                                                        |
| ---------------------------------------- | -------------------------------------------------------------------------------------- |
| แอปเดียวจบเหมือน mockup                  | deploy หน้ารายงานกระทบคนที่กำลังคุยสาย · bundle บวม · presence ไม่มีเจ้าของ            |
| แยกสามแอป agent / supervisor / admin     | ทำ WebRTC + WS + presence ซ้ำสองรอบ และบทบาทจริงคาบเกี่ยวกันอยู่แล้ว                   |
| micro-frontend รวมทุกอย่างใน shell เดียว | ได้ความซับซ้อนของการแยก โดยไม่ได้ประโยชน์ข้อหลัก (แยกจังหวะ deploy จริง ๆ)             |
| เริ่มที่ Electron ตั้งแต่วันแรก          | จ่ายค่า distribution/auto-update ก่อนจะรู้ว่าต้องใช้ native จริงไหม                    |
| ปล่อยเรื่องหลายแท็บไว้แก้ทีหลัง          | เป็นข้อกำหนดของ _สัญญา WS_ ไม่ใช่เรื่อง UI — แก้ทีหลังคือรื้อทุกหน้าที่ subscribe แล้ว |

## เอกสารเกี่ยวข้อง

[ADR-022](022-internal-collaboration.md) · [ADR-004](004-keycloak-iam.md) ·
[ADR-010](010-quality-management.md) · [interaction-data-flow.md](../interaction-data-flow.md) ·
[iam-architecture.md](../iam-architecture.md)

### External softphone control

Owner ยืนยัน 10 พฤศจิกายน 2569 ให้ Workspace รองรับการควบคุม softphone ภายนอกที่ถือเสียงแยกจาก Workspace ตาม [ADR-037](037-external-softphone-control.md). รอบแรกมีเพียง control simulator แบบ opt-in โดยไม่สร้าง SIP session หรือเปลี่ยน Interaction state ของ server; browser phone/embedded owner เดิมยังใช้ ownership/lease ตามข้างต้นจนกว่าจะเปิด connector ที่ตรวจจริง
