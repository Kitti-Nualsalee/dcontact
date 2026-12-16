# Flow — แบบและแผนงาน ฉบับทบทวน (เทียบกับ Zoom Contact Center)

> สถานะ: **owner ยืนยันแล้ว 13 ธันวาคม 2569** (เลือก ก ทั้งหกข้อใน §10) · ข้อตัดสินอยู่ใน
> [ADR-042](../adr/042-flow-runtime-and-automation-participants.md) · ยังไม่เริ่มงานโค้ด
> ต่อยอดจาก [ADR-007](../adr/007-flow-engine.md), [ADR-013](../adr/013-virtual-agent-knowledge.md),
> [ADR-021](../adr/021-flow-expression-node.md) และ [flow-engine.md](../flow-engine.md)
> ตรวจกับโค้ดบน main `63648486`

## 1. สรุปสำหรับตัดสินใจ

รอบนี้ทบทวนสามด้าน: Zoom (หน้าจอจริง ข้อมูลผังที่ export ได้ และเอกสารรายกล่อง 20 บทความ),
โค้ดของเราที่ Flow ต้องไปต่อ และตัวข้อเสนอรอบแรกเอง ผลคือข้อเสนอรอบแรก **ผิดในสาระ 5 จุด และขาดอีก 4 จุด**
ทั้งหมดเกิดจากการเชื่อ ADR-007 (เขียน ก.ค. 2569) โดยไม่เทียบกับระบบที่สร้างจริงหลังจากนั้น

| #   | รอบแรกเสนอ                                                         | ที่พบ                                                                                                                                                            | ข้อเสนอใหม่                                                                                  |
| --- | ------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| 1   | ตัวรันผังอยู่ใน process router เก็บสถานะใน Redis สั่งงานผ่าน Kafka | งาน routing จริงเป็น **library ที่รันใน process ของ telephony (เสียง) และ api (แชต)** สถานะอยู่ใน Postgres ภายใต้ transaction ของ tenant                         | ตัวรันผังเป็น library ไม่มี I/O สถานะอยู่ในตาราง `flow_runs` สอง host เดิมเป็นคนเรียก (§5.1) |
| 2   | ต้องสร้าง topic `dc.channel.commands` ก่อนแชตจะใช้ผังได้           | แชตมีข้อความจากระบบ (`SYSTEM`) และ outbox อยู่แล้ว                                                                                                               | ผังส่งข้อความด้วยทางเดิม ไม่เพิ่ม topic (§5.7)                                               |
| 3   | รอบ 1 เป็นเสียง โดยแปลงเมนู IVR เดิมเป็นผัง                        | เมนู IVR อยู่บนเส้นทาง legacy เท่านั้น สายจริงบน Solo ใช้เส้นทาง managed ซึ่ง **ยังไม่รับสายก่อน Agent รับ ไม่มีการเล่นไฟล์เสียง ไม่มีเสียงไทย และไม่รับปุ่มกด** | เสียงต้องมีงานเตรียม 5 อย่างก่อน (§5.8) จึงเสนอ **เริ่มที่แชต** แล้วทำเสียงเป็นรอบ 3         |
| 4   | Designer ใช้ `@xyflow/react`                                       | Console มีตัวแก้ผังของ Journey อยู่แล้ว ครบทั้ง canvas ที่ใช้คีย์บอร์ดได้, outline, ตรวจผัง, เผยแพร่, ผลการรัน                                                   | Flow Designer **ใช้โครงเดียวกับ Journey** (§5.11)                                            |
| 5   | กล่อง `expression` รอรอบท้าย                                       | `packages/expression` มีตัวประเมินนิพจน์พร้อมเพดานและการ mask แล้ว                                                                                               | กล่อง `condition` ใช้ตั้งแต่รอบ 1                                                            |
| 6   | ตาราง `flow_entry_points` ใหม่                                     | จุดเข้าทุกชนิด (เบอร์ปลายทาง, widget, LINE channel) มีแถวตั้งค่าที่ชี้ `queueId` พร้อม revision และ audit อยู่แล้ว                                               | เพิ่มคอลัมน์ `flowId` ในแถวเดิม ไม่ตั้งตารางใหม่                                             |
| 7   | voice bot แบบสตรีมเสียงเป็นหลัก                                    | Zoom ต่อ voice bot ภายนอกด้วยสาย SIP และเรามี trunk + โทรออกภายนอกแล้ว ส่วนสตรีมต้องรอ ASR/TTS ไทยแบบสดที่ยังไม่มี                                               | **ต่อแบบสาย SIP ก่อน** สตรีมไว้ทีหลัง (§5.9)                                                 |
| 8   | ไม่ได้พูดถึง                                                       | ข้อมูลที่ผังเก็บได้ต้องไปถึงหน้าจอ Agent, visual app, QM และรายงาน (Zoom มีธง "แสดงใน client", "ใช้ในรายงาน", "mask" ต่อตัวแปร)                                  | ตัวแปรมีธงสามตัวนี้ และส่งต่อเป็น **ข้อมูลแนบงาน** ตอนเข้าคิว (§5.6)                         |
| 9   | ไม่ได้พูดถึง                                                       | งานที่บอตจบเองไม่มี Agent, ไม่มีสถานะ "อยู่ในผัง", ไม่มี registry ของปลายทางภายนอก (`int_connections` ยังไม่ถูกสร้าง), ตารางเวลาทำการมีแต่ยังไม่มีใครอ่าน        | ระบุไว้ในแบบและในรอบงานที่เกี่ยวข้อง (§5, §7)                                                |

สิ่งที่ **ยืนตามรอบแรก**: สัญญากลางของผู้ร่วมสนทนาอัตโนมัติ (บอต / AI agent / virtual agent), ผังเป็นเจ้าของเส้นทางเสมอ,
ผังเดินต่อหลังเข้าคิวได้ในรอบท้าย, ไม่ทำ Script เต็มรูป

ลำดับงานใหม่: **1 ตัวรันผัง + แชต → 2 Designer → 3 เสียง ∥ 4 บอตบนแชต → 5 voice bot → 6 ส่วนเสริม** (§7)
owner ตอบคำถาม 6 ข้อแล้ว อยู่ที่ §10

## 2. สิ่งที่ทบทวน

| แหล่ง                                                               | ที่ดู                                                                                                                                                                                                                                                                                                            |
| ------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Zoom Contact Center ของ OSD (อ่านอย่างเดียว ไม่ได้สร้างหรือแก้อะไร) | รายการ Flows + เวอร์ชัน + เมนูต่อแถว, กล่อง Add flow, ตัวแก้ผังของ Voice / Web Chat / Work Item, แผงตั้งค่าและ Exits ของ Start / Route to, แผง Flow variables, Connectors, **ข้อมูลผังจากปุ่ม Show data**, หน้า Variables, Integrations (8 แท็บ), Virtual Agents (Agents, Assets, Support Channels, Preferences) |
| เอกสาร Zoom                                                         | บทความ support 20 เรื่อง (รายกล่อง, ตัวแปร, เวอร์ชัน, debug, import/export), คู่มือต่อ chatbot และ voice bot ภายนอก, Realtime Media Streams                                                                                                                                                                      |
| โค้ดของเรา                                                          | `apps/router/src` ทั้งหมด, `apps/telephony/src` ส่วน managed และ adapter, `apps/api/src` ส่วน webchat / LINE, schema ส่วน Interaction / Conversation / Message / Widget / LineChannel / VoiceDestination / BusinessHours, `packages/expression`, `packages/cxa-contracts`, `apps/console/src/journey-authoring`  |

## 3. Zoom ทำงานอย่างไร

### 3.1 วงจรของผัง

- สถานะต่อเวอร์ชัน: **Draft** (แก้ได้ จุดเข้ายังไม่ทำงาน) → **Published** (อ่านอย่างเดียว) → **Archived** (ถูกแทนเมื่อมีเวอร์ชันใหม่เผยแพร่)
- แก้ผังที่เผยแพร่แล้วต้องกด **Create draft version** · ย้อนเวอร์ชัน = เผยแพร่เวอร์ชัน Archived ซ้ำ
- ทุกเวอร์ชันมีผู้แก้ วันที่ และคำอธิบายเวอร์ชัน · ผังมีคำอธิบายและ tag
- จุดเข้า (entry point) จัดการแยกจากเนื้อผัง ผ่านเมนู **Manage entry point** และจะทำงานเมื่อผังเผยแพร่แล้วเท่านั้น
- Export ได้เฉพาะเวอร์ชัน Published/Archived เป็น JSON · Import สร้างผังใหม่เป็น Draft · Duplicate คัดลอกทุกอย่างยกเว้นจุดเข้า
- **Debug**: เปิดโหมด debug แล้วทดลองติดต่อเข้ามาจริง ดู log ต่อกล่อง 5 ระดับ export เป็นข้อความได้
- ช่องทางตอนสร้างผัง: Voice, Video, Messaging (แยกย่อยตามแอป), Email, Work Item
- เอกสารไม่ระบุกติกาตรวจผังตอนเผยแพร่

### 3.2 รูปข้อมูลของผัง (จาก Show data)

ผังคือ array ของกล่อง แต่ละกล่องถือทางออกของตัวเอง:

```jsonc
{
  "id": "…",
  "name": "SendMedia",
  "type": "SendMedia",
  "top": 270,
  "left": 741,
  "properties": {/* ค่าตั้งของกล่อง ทุกชนิดช่องทางอยู่รวมกัน */},
  "transitions": [
    { "event": "next", "friendlyName": "Next step", "next": "SetSkills" },
    { "event": "sendMediaFailed", "friendlyName": "Send media failed", "next": null },
  ],
}
```

ข้อสังเกตที่มีผลกับแบบของเรา:

- ทางออกอ้างกล่องถัดไป **ด้วยชื่อ** และ **ปล่อยว่างได้** (`next: null`) — ผังตัวอย่างที่เผยแพร่แล้วมีทางออก
  `Overflow`, `Routing failed`, `Send media failed`, `Fail` ว่างทั้งหมด เอกสารบอกว่าเมื่อไม่มีทางออก "the engagement ends"
- เกือบทุกค่าตั้งมีคู่ **"ระบุตรง / จากตัวแปร"** (คิว, agent, เบอร์ปลายทาง, เวลารอ, skill, ข้อความ, ภาษา)
- `properties` ของกล่องเดียวเก็บค่าของทุกช่องทางปนกัน (เสียง วิดีโอ แชต อีเมล) กล่อง Route to มี ~50 ฟิลด์
- แท็บ **Exits** ในแผงขวาเป็น dropdown เลือกกล่องถัดไป จึงต่อเส้นได้โดยไม่ต้องลาก

### 3.3 กล่อง ค่าตั้ง และทางออก

| กล่อง                                             | ค่าตั้งหลัก                                                                                                                                                                                                                                                          | ทางออก                                                                                                                                                                     |
| ------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Start**                                         | จุดเข้า, event script, ชื่อและรูปที่แสดงในแชต                                                                                                                                                                                                                        | หนึ่งทาง                                                                                                                                                                   |
| **Send media**                                    | เสียง (TTS หรือไฟล์จากคลัง), ข้อความ rich text + รูป, วิดีโอ, slide, อีเมล · ข้อความมาจากตัวแปรได้ · ให้ลูกค้ากดข้ามได้                                                                                                                                              | `Next step`, `Send media failed`                                                                                                                                           |
| **Collect input** (เสียง)                         | โหมดรับตัวเลข: จำนวนหลักสูงสุด, ปุ่มจบ · โหมดเมนู: ปุ่มหรือคำ/กลุ่ม intent ต่อทางออก, ผูกทางออกกับ skill ได้ · เสียงพูด (ASR ต้องขอเปิด): ความยาวสูงสุด, เงียบกี่วินาทีถือว่าจบ · prompt ได้ถึง 10 ชิ้น · เวลารอสูงสุด · จำนวนครั้งที่เล่นซ้ำ · **mask ข้อมูลที่กด** | รับตัวเลข: `End of Input`, `Incorrect Input`, `Timeout`, `Send audio failed`, `Speech model error` · เมนู: ทางออกต่อข้อ + `Timeout`, `No Match`                            |
| **Collect input** (ข้อความ)                       | ข้อความถาม, ความยาวคำตอบต่ำสุด/สูงสุด, เวลารอ (ค่าเริ่มต้น 300 วินาที สูงสุด 1,800), quick reply                                                                                                                                                                     | `End of Input`, `Timeout` · quick reply: ทางออกต่อปุ่ม + `Timeout`, `No Match`                                                                                             |
| **Condition**                                     | ชนิด: เวลา, วันที่, เวลาทำการ, ตัวแปร (เทียบค่า หลายค่าคั่น `;` ต่อด้วย And/Or), **ข้อมูลคิว** (Agent ที่รับได้, จำนวนรอ, เวลารอโดยประมาณ, ลำดับในคิว, คิวเปิดอยู่ไหม ฯลฯ 14 ค่า)                                                                                    | ทางออกต่อเงื่อนไข ประเมินบนลงล่าง + `No Match`                                                                                                                             |
| **Route to**                                      | ปลายทาง: คิว, ผังอื่น, inbox, Agent, โทรออก, ตัดสาย, บังคับโทรกลับ · คิวจากตัวแปรได้ พร้อมคิวสำรอง · priority · เวลารอสูงสุด                                                                                                                                         | คิว: `Call finished`, `Overflow`, `Routing failed` · โทรออก: `Call Answered`, `Call Failed`, `Call Not Answered` · inbox: `Recording Complete`, `Hangup`, `Routing Failed` |
| **Set variables**                                 | ตั้งตัวแปร global หรือ custom จากค่าหรือจากตัวแปรอื่น                                                                                                                                                                                                                | `Next Step`                                                                                                                                                                |
| **Set Skills**                                    | หมวด skill + skill ระบุตรงหรือจากตัวแปร (รองรับ array)                                                                                                                                                                                                               | `Success`, `Fail`                                                                                                                                                          |
| **HTTP call**                                     | GET/POST/PUT/PATCH/DELETE, query, body แบบ template `{{ตัวแปร}}`, header, retry 1–3 ครั้ง, map ผลด้วย path แบบจุด                                                                                                                                                    | `Success`, `Fail`                                                                                                                                                          |
| **Script**                                        | JavaScript: `var_get`, `var_set`, `global_var_set`, `req.*` (HTTP), `log.*` · ไม่รองรับ module ภายนอก · มีช่องทดสอบด้วย JSON                                                                                                                                         | `Success`, `Fail`                                                                                                                                                          |
| **DataTable**                                     | อ่านตารางข้อมูลของบัญชี                                                                                                                                                                                                                                              | — (ไม่ได้อ่านเอกสาร)                                                                                                                                                       |
| **Bot**                                           | เลือกบอต, เวลารอสูงสุดต่อข้อความของบอต                                                                                                                                                                                                                               | `Transfer to Staff Service`, `End`                                                                                                                                         |
| **Survey**                                        | เลือกแบบสำรวจ ทับค่าระดับคิว                                                                                                                                                                                                                                         | —                                                                                                                                                                          |
| **Subflow / Connector / Profile update and sync** | เรียกผังย่อย / connector สำเร็จรูป / หา contact ที่ตรงแล้วผูกกับงาน                                                                                                                                                                                                  | —                                                                                                                                                                          |

เมนูกล่องเปลี่ยนตามช่องทาง: เสียงไม่มี Survey, Work Item ไม่มี Collect input และ Bot
เอกสาร **ไม่ระบุ**: timeout ของ HTTP call และ Script, เพดานของ Script, ตัวดำเนินการเทียบค่า, ค่าเข้า/ออกและความลึกของ subflow

### 3.4 ตัวแปร

- สามระดับ: **system** (อ่านอย่างเดียว จัดกลุ่ม: Account, Agent, Consumer, Engagement, Transfer ฯลฯ — กลุ่ม Engagement มี 88 ตัว),
  **custom global** (ผู้ดูแลสร้างเป็นกลุ่ม), **local ของผัง** (รวมผลของกล่อง เช่น `CollectInput.Digits`)
- ชนิด: String, Number, Boolean, Date/time, Currency, Percent, Email, URL, Phone, JSON, Array
- ที่มาของค่า: ค่าเริ่มต้น, **จากข้อมูลหน้าเว็บ**, **จากการยืนยันตัวตนของลูกค้า**, ค่าที่ผูกข้ามผัง
- ธงต่อตัวแปร: **แสดงใน client ของ Agent**, **ใช้ในรายงาน**, **mask**
- แผงตัวแปรใน editor ยังดึง **ฟิลด์ของรายชื่อลูกค้า** มาใช้ได้ (standard และ custom)

### 3.5 บอต, Virtual Agent และส่วนเชื่อมอื่น

| เรื่อง                           | Zoom                                                                                                                                                                                                                |
| -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Zoom Virtual Agent               | ผลิตภัณฑ์แยก สองแบบ: Receptionist (ตั้งไม่กี่คลิก) และ Advanced AI agent (prompt เอง, เชื่อมระบบภายนอก, โอนให้คน) · มีคลัง asset, แบบฟอร์ม, "support channel" ที่ชี้กลับ Contact Center · เสียบเข้าผังผ่านกล่อง Bot |
| ความเป็นส่วนตัวของ Virtual Agent | ลบข้อมูลส่วนบุคคลอัตโนมัติตามชนิด (ที่อยู่, เลขบัตร, อีเมล ฯลฯ 25 ชนิด) + regex + คำ, บล็อกข้อความที่มีข้อมูลอ่อนไหว, ปิดงานเมื่อเงียบ, หน่วงเวลาพิมพ์, อายุการเก็บข้อมูล                                           |
| แชตบอตภายนอก                     | "action" (ส่งแล้วรอคำตอบ) + "trigger" (บอต push กลับทาง webhook) · ตัวแปรของงานส่งให้เฉพาะข้อความแรก · บอตตอบ `completed: true` เพื่อคืนงาน · บอตสำเร็จรูป: Dialogflow, Lex, Kore.ai, Cognigy, ServiceNow           |
| voice bot ภายนอก                 | กล่อง Bot โอนขาเสียงไปหาบอตทาง SIP · ข้อมูลเล็กไปกับ SIP header · สรุป, transcript, metadata กลับทาง webhook **ก่อน** บอตคืนสายด้วย SIP REFER                                                                       |
| Streaming                        | ส่งเสียงและ transcript สดของงานให้แอปภายนอกทาง WebSocket เปิดต่อคิวหรือต่อผัง — ใช้กับผู้ช่วย Agent และการตรวจ ไม่ใช่ voice bot                                                                                     |
| Visual apps                      | แอปที่ฝังในหน้าจอ Agent กำหนดต่อคิว                                                                                                                                                                                 |
| Engagement control               | แอปภายนอกสั่งงานกับ engagement ผ่าน API ได้เมื่อผู้ดูแลเปิด                                                                                                                                                         |
| Event script (บน Start)          | รันโค้ดเมื่อเกิดเหตุการณ์ของงาน: เริ่ม, Agent รับ, โอน, ปิด, บันทึก disposition, แบบสำรวจเสร็จ ฯลฯ                                                                                                                  |

เอกสารไม่ระบุว่าเกิดอะไรเมื่อบอตเงียบหายนอกจาก "เวลารอสูงสุดต่อข้อความ" และไม่ระบุทางส่งตัวแปรจากบอตกลับเข้าผัง

## 4. สภาพจริงของระบบเรา

| เรื่อง                              | สิ่งที่พบ                                                                                                                                                                                                                    | ที่อยู่                                                                                                 |
| ----------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| ไม่มี "process router" ที่รับทุกงาน | `apps/router` เป็นทั้ง process (เส้นทางเสียง legacy ผ่าน Kafka) และ **library** ที่ telephony กับ api import ไปรัน                                                                                                           | `apps/router/src/index.ts`, `apps/telephony/src/managed-voice-telephony.ts`, `apps/api/src/main.ts`     |
| สถานะของงาน                         | Postgres ทั้งหมด ล็อกแถวใน transaction ของ tenant (RLS) · timer ทำด้วย tick วนอ่านแถวที่ถึงเวลา · ไม่มีการใช้ Redis                                                                                                          | `managed-voice-runtime.ts`, `webchat-routing.ts`                                                        |
| เสียง: สองเส้นทาง                   | **legacy** (คิวที่ `voiceConfigVersion` ว่าง): Kafka, มีเมนู IVR · **managed** (v1): รันใน telephony สั่ง FreeSWITCH ตรง — เป็นเส้นทางที่ tenant demo บน Solo ใช้                                                            | `inbound-voice-router.ts`, `managed-voice-runtime.ts`                                                   |
| managed รับเฉพาะเข้าคิวตรง          | เงื่อนไขในโค้ด: `entry_mode='DIRECT_QUEUE'`, offer 20 วินาที, รอรวม 60 วินาที, จบด้วยวางสาย                                                                                                                                  | `managed-voice-runtime.ts` (`createCall`)                                                               |
| ลูกค้ายังไม่ถูกรับสายระหว่างรอ      | managed `uuid_answer` ตอน bridge กับ Agent เท่านั้น ระหว่างรอสายของลูกค้ายังไม่ถูกรับ                                                                                                                                        | `managed-voice-adapter.ts`                                                                              |
| เสียงที่เล่นให้ลูกค้าได้            | เฉพาะ `say:flite` (เสียงสังเคราะห์อังกฤษ) และ `detect_speech:pocketsphinx` บนเส้นทาง legacy · ไม่มีการเล่นไฟล์เสียง ไม่มีคลังไฟล์เสียง ไม่มีเสียงไทย                                                                         | `freeswitch-command-adapter.ts`                                                                         |
| ปุ่มกด                              | telephony รับ event `DTMF` แล้วส่งให้ legacy เท่านั้น managed ไม่อ่าน                                                                                                                                                        | `freeswitch-normalizer.ts`, `managed-voice-telephony.ts`                                                |
| แชต                                 | Web chat และ LINE ใช้ตัวแจกงานชุดเดียว (`CHAT_CHANNELS`) · งานถูกสร้างเป็น `QUEUED` พร้อม `queueId` จาก widget/channel ทันที                                                                                                 | `webchat-routing.ts`, `webchat-service.ts`, `line-chat-service.ts`                                      |
| ข้อความจากระบบ                      | มี `SenderType.SYSTEM` ใช้กับคำทักทายของ widget และข้อความตอบอัตโนมัติของ LINE · ข้อความขาออกเป็น outbox ในตาราง message                                                                                                     | schema `Message`, `WebchatWidget.greetingTh/En`, `LineChannel.autoReplyText`                            |
| สถานะงาน                            | `QUEUED, ASSIGNED, ACTIVE, WRAPUP, COMPLETED, ABANDONED` — ไม่มีสถานะ "อยู่ในผัง" · IVR เดิมใช้ `QUEUED` + `queueId` ว่าง + คอลัมน์ `ivr*`                                                                                   | schema `Interaction`                                                                                    |
| เวลาทำการ                           | มีตาราง `business_hours` (ร่างตอนสร้าง tenant) แต่ **ไม่มีโค้ดส่วนไหนอ่าน** · วันหยุดมีเฉพาะของ Contact Governance                                                                                                           | schema, `platform-control`                                                                              |
| นิพจน์                              | `packages/expression`: ประเมิน AST แบบ JSON, เพดาน 256 node / ลึก 32 / 50 ms, mask ค่าอ่อนไหว — Journey ใช้อยู่                                                                                                              | `packages/expression/src/evaluator.ts`                                                                  |
| ตัวแก้ผัง                           | Journey authoring: เอกสารผัง (`trigger` + `nodes` + `edges` ที่อ้าง `portId` + `layout` แยก), reducer ของคำสั่ง, canvas + outline ใช้คีย์บอร์ดได้ครบ, diagnostics, compile, review สองคน, publish, runs, template, simulator | `apps/console/src/journey-authoring/`, `packages/cxa-contracts`, `apps/journey/src/journey-authoring-*` |
| ปลายทางภายนอก                       | `int_connections` ใน integration-platform.md **ยังไม่ถูกสร้าง**                                                                                                                                                              | —                                                                                                       |
| บอต, คลังความรู้                    | ยังไม่มี (`apps/bot` ไม่มี)                                                                                                                                                                                                  | —                                                                                                       |
| สิทธิ์ใช้งาน                        | licensing.md กำหนด `flows.enabled`, `maxPublished` ไว้แล้ว                                                                                                                                                                   | `docs/licensing.md`                                                                                     |

## 5. แบบที่เสนอ

### 5.1 โครง

```mermaid
flowchart LR
  subgraph hosts[Host เดิม]
    API[apps/api · webchat / LINE]
    TEL[apps/telephony · managed voice]
  end
  ENG[packages/flow-engine<br/>ตัวรันผัง ไม่มี I/O]
  DB[(Postgres<br/>flows · flow_versions · flow_runs)]
  API -- event + ports --> ENG
  TEL -- event + ports --> ENG
  ENG -- สถานะใหม่ + effect --> DB
  API -- ส่งข้อความ / เข้าคิวแชต --> RT[router libs เดิม]
  TEL -- รับสาย เล่นเสียง / เข้าคิวเสียง --> RT
  CON[Console · Flow Designer] --> AAPI[api: flow authoring] --> DB
```

- **ตัวรันผังเป็นฟังก์ชันเดียว**: `step(definition, run, event) → { run, effects[] }` ไม่แตะฐานข้อมูล เครือข่าย หรือนาฬิกาเอง
  host เป็นคนโหลด/ล็อกแถว `flow_runs` ใน transaction ของ tenant เดียวกับที่แตะ `interactions` แล้วทำ effect ผ่าน port ของช่องทาง
- event ที่เข้า: เริ่มงาน, ลูกค้าตอบ (ข้อความ / ปุ่มกด), ผลของ effect, ถึงเวลา, ผลจากคิว, คำตอบจากผู้ร่วมสนทนาอัตโนมัติ
- effect ที่ออก: ส่งข้อความ, รับสาย + เล่นเสียง, รอคำตอบ, เข้าคิว, จบงาน, เรียก HTTP, เริ่ม session กับผู้ร่วมสนทนา
- กันทำซ้ำด้วย `seq` ของ run: event ที่ไม่ตรงกับ `waitToken` ปัจจุบันถูกทิ้ง effect ภายนอกใช้คีย์ `(runId, seq)`
- timer: tick ของ host อ่าน `flow_runs` ที่ `wake_at` ถึงแล้ว (index บน `tenant_id, wake_at` เฉพาะแถวที่รออยู่)
- เพราะตัวรันไม่มี I/O **การทดลองเดินผัง (test run) คือการรันตัวเดียวกันกับ port ปลอม** — ได้มาเกือบฟรี จึงย้ายจากรอบท้ายมาอยู่กับ Designer

แก้ ADR-007 ข้อ 3 (interpreter ใน `apps/router`), ข้อ 4 (สถานะใน Redis), ข้อ 5 (`dc.channel.commands`) และข้อ 8 (React Flow)

### 5.2 ตาราง

| ตาราง                                                                         | เนื้อหา                                                                                                                                                   | รอบ                |
| ----------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------ |
| `flows`                                                                       | ชื่อ, คำอธิบาย, ตระกูลช่องทาง (`VOICE` \| `CHAT`), ชนิด (`MAIN` \| `SUBFLOW`), เวอร์ชันที่เผยแพร่อยู่                                                     | 1                  |
| `flow_versions`                                                               | เลขเวอร์ชัน, สถานะ (`DRAFT` \| `PUBLISHED` \| `ARCHIVED`), เอกสารผัง, ผล compile, digest, หมายเหตุ, ผู้แก้/ผู้เผยแพร่ · มี draft ได้หนึ่งตัวต่อผัง        | 1                  |
| `flow_runs`                                                                   | หนึ่งแถวต่องาน: ผัง + เวอร์ชันที่ pin, สถานะ, กล่องปัจจุบัน, สิ่งที่รอ + `wake_at`, `seq`, ตัวแปร, ลำดับขั้นที่เดิน (trace), ผลลัพธ์ · ลบหลังจบงาน 30 วัน | 1                  |
| `flow_audit_events`                                                           | สร้าง แก้ เผยแพร่ ย้อน ผูกจุดเข้า — เพิ่มได้อย่างเดียว                                                                                                    | 1                  |
| คอลัมน์ `flow_id` ใน `webchat_widgets`, `line_channels`, `voice_destinations` | ผูกจุดเข้ากับผัง · ว่าง = ทำงานแบบเดิมทุกประการ                                                                                                           | 1 (แชต), 3 (เสียง) |
| `prompt_assets`                                                               | ไฟล์เสียงของ tenant: ชื่อ, ภาษา, ที่เก็บ, ความยาว                                                                                                         | 3                  |
| `automation_participants`, `automation_sessions`                              | ผู้ร่วมสนทนาที่ลงทะเบียน และ session ต่องาน                                                                                                               | 4                  |

ทุกตารางมี `tenant_id` + RLS ตามแบบเดิม · `flow_runs.status`: `RUNNING, WAITING, SUSPENDED, HANDED_OFF, ENDED, FAILED`
(`SUSPENDED` ใช้ในรอบ 6 แต่มีในชนิดข้อมูลตั้งแต่รอบ 1)

งานที่อยู่ในผังใช้ `interactions.state = QUEUED` กับ `queue_id` ว่าง ตามแบบที่ IVR เดิมทำ — ไม่เพิ่มค่าใน enum ของสถานะงาน
งานที่จบในผังโดยไม่ถึง Agent ปิดเป็น `COMPLETED` พร้อม `metadata.flow.resolvedBy = "AUTOMATION"` เพื่อให้รายงานแยกได้

### 5.3 วงจรของผัง

ตาม Zoom เกือบทั้งหมด เพราะตรงกับที่ Journey ทำอยู่แล้ว:

- แก้ได้เฉพาะ draft · เผยแพร่แล้วอ่านอย่างเดียว · "สร้างร่างจากเวอร์ชันนี้" · ย้อน = เผยแพร่เวอร์ชันเก่าซ้ำ
- งานที่กำลังเดิน pin เวอร์ชันไว้ การเผยแพร่ไม่กระทบงานค้าง
- จุดเข้าผูกกับ **ผัง** ไม่ใช่เวอร์ชัน และผูกได้เมื่อผังมีเวอร์ชันที่เผยแพร่แล้วเท่านั้น
- Export เป็น JSON · Import เป็น draft ใหม่และให้ map คิว/ไฟล์เสียง/ผู้ร่วมสนทนาใหม่ · Duplicate ไม่คัดลอกจุดเข้า

**ต่างจาก Zoom โดยตั้งใจ — ตรวจผังก่อนเผยแพร่ (Zoom ปล่อยทางออกว่างได้ แล้วงานจบเงียบ):**

| กติกา                                                     | เหตุผล                                                                                  |
| --------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| ทุกทางออกต้องต่อไปกล่องอื่น หรือเลือก "จบงาน" อย่างชัดเจน | ผังตัวอย่างของ Zoom มีทางออก error ว่างทุกตัว ลูกค้าที่ตกทางนั้นถูกตัดโดยไม่มีใครตั้งใจ |
| ต้องมีกล่องทางสำรองของผัง                                 | ADR-007 เดิม                                                                            |
| กล่องต้องใช้ได้กับตระกูลช่องทางของผัง                     | Designer แสดงเฉพาะกล่องที่ใช้ได้อยู่แล้ว นี่คือด่านที่สอง                               |
| คิว ไฟล์เสียง ผู้ร่วมสนทนา ที่อ้างถึงต้องยังเปิดใช้อยู่   |                                                                                         |
| ไม่มีวงที่ไม่ผ่านการรอลูกค้า · ไม่เกิน 200 กล่อง          | ผังที่วนเองทำให้งานค้าง                                                                 |

เพดานตอนรัน: 500 ขั้นต่องาน, ตัวแปรรวม 64 KB — เกินแล้วไปทางสำรอง

### 5.4 รูปเอกสารผัง

ใช้รูปเดียวกับเอกสารผังของ Journey (`AuthoringDocumentV1`): ทางออกเป็น **port ที่มีชื่อ** เส้นอ้าง `nodeId` + `portId` และตำแหน่งบนจออยู่แยกใน `layout`
ตัวรันผังไม่อ่าน `layout` · ค่าตั้งที่ Zoom ให้เลือก "ระบุตรง / จากตัวแปร" ใช้รูป `{ "value": … }` หรือ `{ "var": "…" }`

```jsonc
{
  "schemaVersion": "FLOW_AUTHORING_V1",
  "family": "CHAT",
  "variables": [
    {
      "key": "topic",
      "type": "string",
      "showToAgent": true,
      "reportable": true,
      "sensitive": false,
    },
  ],
  "trigger": { "nodeId": "start", "type": "TRIGGER" },
  "nodes": [
    {
      "nodeId": "hours",
      "type": "CONDITION",
      "config": { "kind": "BUSINESS_HOURS", "scheduleId": "…" },
    },
    {
      "nodeId": "ask",
      "type": "COLLECT",
      "config": {
        "mode": "QUICK_REPLY",
        "assign": "topic",
        "timeoutSec": 300,
        "prompt": { "th": "ต้องการติดต่อเรื่องอะไรคะ", "en": "How can we help?" },
        "options": [
          { "portId": "billing", "label": { "th": "ค่าบริการ" } },
          { "portId": "support", "label": { "th": "แจ้งปัญหา" } },
        ],
      },
    },
    {
      "nodeId": "q_support",
      "type": "QUEUE",
      "config": { "queue": { "value": "…uuid…" }, "priority": { "value": 1 } },
    },
    {
      "nodeId": "closed",
      "type": "SEND",
      "config": { "text": { "th": "ขณะนี้อยู่นอกเวลาทำการ" } },
    },
    { "nodeId": "bye", "type": "END", "config": {} },
  ],
  "edges": [
    { "source": { "nodeId": "start", "portId": "next" }, "target": { "nodeId": "hours" } },
    { "source": { "nodeId": "hours", "portId": "open" }, "target": { "nodeId": "ask" } },
    { "source": { "nodeId": "hours", "portId": "closed" }, "target": { "nodeId": "closed" } },
    { "source": { "nodeId": "ask", "portId": "support" }, "target": { "nodeId": "q_support" } },
    { "source": { "nodeId": "ask", "portId": "timeout" }, "target": { "nodeId": "q_support" } },
  ],
  "settings": { "fallbackNodeId": "q_support" },
  "layout": { "nodes": { "start": { "x": 0, "y": 0 } } },
}
```

### 5.5 กล่อง ทางออก และรอบที่ทำ

ชื่อกล่องตาม flow-engine.md เดิม · ทางออกได้จากการเทียบกับ Zoom รายกล่อง

| กล่อง                                                              | ค่าตั้งหลัก                                                                                                                                                                                   | ทางออก                                                                                   | รอบ            |
| ------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- | -------------- |
| `trigger`                                                          | — (จุดเข้าผูกจากหน้าตั้งค่าช่องทาง)                                                                                                                                                           | `next`                                                                                   | 1              |
| `play` / send                                                      | แชต: ข้อความต่อภาษา, จากตัวแปรได้ · เสียง: ไฟล์เสียงต่อภาษา (หลายชิ้นต่อกัน), ให้กดแทรกได้หรือไม่                                                                                             | `next`, `failed`                                                                         | 1 แชต, 3 เสียง |
| `collect`                                                          | แชต: quick reply (ทางออกต่อข้อ) หรือข้อความอิสระ (ความยาว, เก็บลงตัวแปร) · เสียง: เมนู (ปุ่ม → ทางออก) หรือรับตัวเลข (จำนวนหลัก, ปุ่มจบ, เว้นระหว่างปุ่ม) · เวลารอ, เล่นซ้ำกี่ครั้ง, **mask** | ต่อข้อ + `timeout`, `noMatch`, `failed` · รับตัวเลข/ข้อความ: `done`, `timeout`, `failed` | 1 แชต, 3 เสียง |
| `condition`                                                        | เวลาทำการ, ช่วงเวลา/วันที่, เทียบตัวแปร (ใช้ `packages/expression`), **สถานะคิว** (Agent ที่รับได้, จำนวนรอ, รอนานสุด)                                                                        | ต่อกิ่ง ประเมินบนลงล่าง + `else`                                                         | 1              |
| `setvar`                                                           | ตั้งตัวแปรของผัง รวมตัวแปรสงวน `routing.skills`, `routing.priority`                                                                                                                           | `next`                                                                                   | 1              |
| `queue`                                                            | คิวระบุตรงหรือจากตัวแปร (มีคิวสำรอง), priority, skill ที่ต้องมี                                                                                                                               | รอบ 1: จบผังที่นี่ · รอบ 6: `overflow`, `routingFailed`, `completed`                     | 1              |
| `end`                                                              | แชต: ข้อความปิด · เสียง: วางสาย                                                                                                                                                               | —                                                                                        | 1              |
| `api`                                                              | ปลายทางที่ลงทะเบียน, method, body แบบ template, timeout ≤ 3 วินาที, retry ≤ 2, map ผลด้วย path                                                                                                | `success`, `failed`                                                                      | 4              |
| `bot` (ผู้ร่วมสนทนาอัตโนมัติ)                                      | §5.9                                                                                                                                                                                          | `resolved`, `handoff`, `failed`, `timeout`                                               | 4 แชต, 5 เสียง |
| `subflow`                                                          | ผังย่อย + ค่าเข้า/ออกแบบระบุชัด, ลึกไม่เกิน 3, ห้ามวน                                                                                                                                         | `done`, `failed`                                                                         | 6              |
| `lookup`                                                           | อ่านตารางข้อมูลของ tenant ด้วยคีย์                                                                                                                                                            | `found`, `notFound`                                                                      | 6              |
| `identify`                                                         | หา contact ใน Cus360 จากเบอร์/บัญชี/ค่าที่เก็บได้ แล้วผูกกับงาน                                                                                                                               | `matched`, `notMatched`, `ambiguous`                                                     | 6              |
| `callback`, `voicemail`, `transfer`, `survey`, `case`, `caseOwner` | ตาม flow-engine.md เดิม                                                                                                                                                                       | ตามเดิม                                                                                  | 6 ตามโมดูล     |

สิ่งที่ **ไม่ทำตาม Zoom**: Script (คง ADR-021), กล่อง Set Skills แยก (ใช้ `setvar`), event script บน Start
(เหตุการณ์หลังงานเป็นงานของ Journey และ webhook ซึ่งมี `interaction.outcome_recorded` อยู่แล้ว), Video, Work Item, Email

### 5.6 ตัวแปรและข้อมูลแนบงาน

| ขอบเขต      | ตัวอย่าง                                                                     | เขียนได้      |
| ----------- | ---------------------------------------------------------------------------- | ------------- |
| `system.*`  | ช่องทาง, เวลา, ภาษา, เบอร์ผู้โทร/เบอร์ที่โทรเข้า, widget, หน้าเว็บที่เปิดแชต | ไม่ได้        |
| `contact.*` | ชื่อ, ระดับ, ฟิลด์ของลูกค้า — มีค่าเมื่อระบุตัวตนแล้วเท่านั้น                | ไม่ได้        |
| `vars.*`    | ตัวแปรที่ผังประกาศ + ผลของกล่อง (`nodes.<กล่อง>.<ผล>`)                       | ได้           |
| `routing.*` | `skills`, `priority` — กล่อง `queue` อ่าน                                    | ผ่าน `setvar` |

- ชนิด: string, number, boolean, datetime, phone, json · ต้องประกาศก่อนใช้ ชนิดไม่ตรง = ไปทางสำรอง
- ธงต่อตัวแปร: `showToAgent`, `reportable`, `sensitive`
- **ตอนเข้าคิว** ตัวแปรที่ `showToAgent` ถูกคัดลอกเป็นข้อมูลแนบงาน (`interactions.metadata.flow.attached`)
  ทุกระบบปลายน้ำอ่านจากที่เดียว: หน้ารับงานของ Agent, visual app, QM, รายงาน
- ตัวแปร `sensitive`: mask ใน trace, ไม่ส่งให้ Agent และผู้ร่วมสนทนาภายนอกเว้นแต่อนุญาตเป็นรายตัว, ไม่อยู่ใน log
- ไม่มีตัวแปร global ที่ผังเขียนได้ ค่าที่ใช้ร่วมหลายผังเป็น `lookup` (อ่านอย่างเดียว)

### 5.7 แชต (รอบ 1)

1. ลูกค้าเริ่มแชต (web chat) หรือส่งข้อความแรก (LINE) — จุดเข้ามี `flow_id`
   → สร้างงาน `QUEUED` โดย `queue_id` ว่าง + แถว `flow_runs` แล้วเรียก `step`
2. `play` → เขียน message ผู้ส่ง `SYSTEM` ลงบทสนทนาเดิม ส่งออกด้วยทางเดิม
3. `collect` → run เป็น `WAITING` · ข้อความถัดไปของลูกค้าถูกบันทึกเป็น message ตามปกติ แล้วส่งเข้า `step`
   quick reply: widget แสดงเป็นปุ่ม, LINE ใช้ quick reply ของ Messaging API, พิมพ์เองที่ตรงกับข้อใดข้อหนึ่งนับเป็นข้อนั้น
4. `queue` → ตั้ง `queue_id`, `queued_at` แล้วปล่อยให้ตัวแจกงานแชตเดิมทำต่อ (ไม่แก้ตัวแจกงาน)
5. `end` → ปิดงานด้วยเหตุผลใหม่ `FLOW_ENDED`
6. ลูกค้าเงียบเกินเวลารอ → ทางออก `timeout` · ลูกค้าออกจากแชต → run จบเป็น `ABANDONED`

ผลต่อของเดิม: widget/channel ที่ไม่ผูกผังใช้คำทักทายและ `queueId` เดิม · เมื่อผูกผัง คำทักทายของ widget ถูกข้าม (ผังเป็นคนทัก)

### 5.8 เสียง (รอบ 3)

งานเตรียมที่ต้องทำก่อนผังเสียงจะเดินได้ ทั้งหมดอยู่บนเส้นทาง managed:

| #   | งาน                                                                            | เหตุผล                                                                                                                                                    |
| --- | ------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | จุดเข้าแบบ `FLOW` ใน managed: รับสาย (`uuid_answer`) ตอนเริ่มผัง               | ผังต้องเล่นเสียงและรับปุ่ม ซึ่งทำกับสายที่ยังไม่รับไม่ได้ · **ผลต่อลูกค้า: สายถูกนับว่ารับแล้วตั้งแต่เริ่มผัง** (ค่าโทรเริ่มเดิน) ต่างจากเข้าคิวตรงวันนี้ |
| 2   | คลังไฟล์เสียง (`prompt_assets`) + เล่นไฟล์ผ่าน FreeSWITCH                      | ไม่มีเสียงไทยในระบบ ทางที่ทำได้ทันทีคือไฟล์ที่ลูกค้าอัด/อัปโหลด เก็บใน object storage และให้ FreeSWITCH อ่านผ่าน mount แบบเดียวกับไฟล์บันทึกเสียง         |
| 3   | รับปุ่มกดบนสาย managed                                                         | event `DTMF` มาถึง telephony อยู่แล้ว แต่ managed ไม่อ่าน                                                                                                 |
| 4   | รอคิวหลังรับสาย: เสียงระหว่างรอ + เวลารอสูงสุดนับจากเข้าคิว + การกระทำเมื่อครบ | policy v1 ของ managed ตายตัว (รอรวม 60 วินาทีก่อนรับสาย แล้ววางสาย) ใช้กับสายที่รับแล้วไม่ได้                                                             |
| 5   | ตัวอ่านเวลาทำการ                                                               | ตารางมีแต่ไม่มีใครอ่าน (ใช้กับแชตในรอบ 1 ก่อน)                                                                                                            |

เพิ่มเติม:

- ผังเสียงไม่บันทึกเสียงช่วงที่อยู่ในผัง (การบันทึกเริ่มตอน bridge ตามเดิม) ปุ่มที่กดในกล่องที่ตั้ง mask จึงไม่อยู่ในไฟล์เสียง
- ลูกค้าวางสายระหว่างผัง → run จบ `ABANDONED` · telephony restart → โหลด run ที่ค้างพร้อมสายที่ยังอยู่ (ต่อยอดการ restore ของ #1043)
- เส้นทาง legacy และเมนู IVR เดิมไม่ถูกแตะ เลิกใช้เมื่อผังเสียงครอบคลุมแล้ว
- เสียงสังเคราะห์ไทย (TTS) และการรับเสียงพูด เป็น provider ที่เสียบทีหลังด้วยแนวเดียวกับ ASR provider ของ QM

#### ลำดับ PR ของรอบ 3

| ชิ้น                 | ได้อะไร                                                                                                       | แตะสายจริงหรือไม่         |
| -------------------- | ------------------------------------------------------------------------------------------------------------- | ------------------------- |
| 3a ตัวรันผัง         | `packages/flow-engine` รองรับตระกูล `VOICE`: เล่นไฟล์เสียง, เมนูกดปุ่ม, รับตัวเลข, เข้าคิวพร้อมเวลารอ, วางสาย | ไม่                       |
| 3b คลังไฟล์เสียง     | ตาราง `prompt_assets` + RLS, อัปโหลดและแปลงไฟล์, หน้าคลังใน Console                                           | ไม่                       |
| 3c host ใน telephony | จุดเข้าที่ผูกผัง: รับสาย เล่นไฟล์ อ่านปุ่ม, การรอคิวหลังรับสาย, โหลดงานที่ค้างหลัง restart                    | ใช่ (เฉพาะเบอร์ที่ผูกผัง) |
| 3d Designer          | สร้างผังเสียง ตั้งค่ากล่อง ผูกเบอร์ และทดลองเดินผังด้วยปุ่มกด                                                 | ไม่                       |
| 3e ทดลองสายจริง      | สายเข้าบน Solo ด้วยเบอร์ทดสอบ (รอ owner อนุมัติขึ้น Solo)                                                     | ใช่                       |

คลังไฟล์เสียง (3b) เลือกทำแบบนี้:

- Console แปลงไฟล์ที่เลือก (MP3, M4A, WAV) เป็น WAV 8 kHz mono 16-bit ในเบราว์เซอร์ คนอัปโหลดจึงฟังเสียงแบบโทรศัพท์ได้ก่อนบันทึก และ API ไม่ต้องมีตัวถอดรหัสเสียง
- API ตรวจรูปแบบซ้ำ เก็บเฉพาะตัวเสียงและเขียน header ใหม่เอง ยาว 0.2 วินาทีถึง 3 นาที ไม่เกิน 200 ไฟล์ต่อ tenant
- ไฟล์อยู่ใน object storage (`S3_BUCKET_PROMPTS`, ค่าเริ่มต้น `voice-prompts`) ที่ `<tenant_id>/<id>.wav` และไม่ถูกแก้หลังบันทึก ถ้าจะแก้เสียงให้เพิ่มไฟล์ใหม่แล้วเลือกในผัง
- Admin เพิ่ม แก้ชื่อ และลบ Supervisor ดูและฟังได้ ไฟล์ที่ผังเผยแพร่แล้วหรือสายที่ยังไม่จบใช้อยู่ ลบไม่ได้ (ไม่มีสถานะปิดใช้แยก)
- ยกไป 3c: ตอนเริ่มสายต้องล็อกผังหรือไฟล์ที่ใช้ (`FOR SHARE`) กันไฟล์ถูกลบระหว่างเริ่ม และข้ามไฟล์ที่หาไม่เจอโดยไม่ทำให้สายล้ม ตอนประกอบที่อยู่ไฟล์ใช้ id ตัวพิมพ์เล็ก
- ยกไป 3d: ตรวจว่าภาษาของไฟล์ตรงกับช่องภาษาในผัง

รายละเอียดที่ Lead เลือกใน 3a (ย้อนกลับได้):

- เวลารอคำตอบนับจากเสียงถามจบ ไม่กดจนหมดเวลาหรือกดผิดนับเป็นหนึ่งครั้งเท่ากัน ครบจำนวนแล้วจึงออก `timeout` หรือ `noMatch`
- ปุ่มที่กดระหว่างเสียงทักทายที่ตั้งให้กดแทรกได้ ใช้ตอบเมนูถัดไปทันทีโดยไม่เล่นเสียงเมนู
- ตัวเลือกในเมนูเปลี่ยนภาษาของสายได้ (เช่น กด 9 ฟังภาษาอังกฤษ)
- กล่องเข้าคิวของผังเสียงต้องตั้งเวลารอสูงสุด (30–3,600 วินาที) ครบแล้วเล่นเสียงแจ้งถ้ามี แล้ววางสาย ทางออก `overflow` ยังเป็นงานรอบ 6
- ไฟล์ที่เล่นไม่ได้ไปทางสำรองของผัง จึงไม่มีทางออก `failed` บนกล่องเล่นเสียงและกล่องรับปุ่ม (ต่างจากตาราง §5.5)

รายละเอียดที่ Lead เลือกใน 3c (ย้อนกลับได้):

- เบอร์ผูกผังด้วยคอลัมน์ `voice_destinations.flow_id` คิวเดิมของเบอร์ยังอยู่และใช้เป็นทางสำรองเมื่อผังพัง ปิด `FLOWS` หรือไม่มีผังที่เผยแพร่ ใน 3c ยังไม่มีทางผูกเบอร์จากหน้าจอหรือ API (guard ในฐานข้อมูลยังไม่ยอม) เปิดใน 3d
- สายในผังอยู่ได้ไม่เกิน 1 ชั่วโมง เมื่อเข้าคิวแล้วนับเวลารอใหม่ตามกล่องเข้าคิว และ Agent ไม่ถูกเสนอสายที่ยังอยู่ในผัง
- ระหว่างรอคิวเล่นไฟล์ที่ตั้งไว้วนไป ถ้าไม่ได้ตั้งไว้หรือไฟล์หาไม่เจอ ลูกค้าได้ยินเสียงสัญญาณเรียก
- ครบเวลารอ: เล่นเสียงแจ้งให้จบแล้ววางสาย เหตุผลสิ้นสุดคือ `QUEUE_WAIT_EXCEEDED`
- Agent ที่ไม่รับสายจากผังถูกเสนอสายเดิมอีกครั้งหลัง 60 วินาที เพราะเวลารอยาวกว่าสายที่เข้าคิวตรง
- คำสั่งเล่นเสียงและรับสายไม่เก็บลงฐานข้อมูล ถ้าหายไปตัวจับเวลาของผังพาไปต่อเอง หลัง restart ระบบตรวจสายที่ยังอยู่ สายที่รอคิวได้ยินเสียงรอใหม่ สายที่อยู่ในผังเดินต่อเมื่อครบเวลาของขั้นปัจจุบัน (เมนูถูกถามซ้ำ)
- ค่าที่ตั้งเป็นข้อมูลอ่อนไหวถูกแทนด้วย `[MASKED]` ในฐานข้อมูลเมื่อผังจบ
- สำเนาไฟล์เสียงอยู่ใน `voice-prompts` ใต้โฟลเดอร์บันทึกเสียงที่ FreeSWITCH กับ Telephony ใช้ร่วมกัน (เปลี่ยนได้ด้วย `FREESWITCH_PROMPTS_DIR` และ `FREESWITCH_PROMPTS_HOST_DIR`) สำเนาที่ไม่มีใครใช้ 7 วันถูกลบ
- priority จากผังยังไม่มีผล เหมือนแชต

รายละเอียดที่ Lead เลือกใน 3d (ย้อนกลับได้):

- ผูกเบอร์กับผังที่หน้า จุดเข้า ด้วย API เดิม (`VOICE_DESTINATION`) เห็นเฉพาะเบอร์ที่ managed voice ดูแลและเข้าคิวโดยตรง ใช้ `config_revision` กันแก้ชนกัน และฐานข้อมูลยอมให้ Admin เปลี่ยนเฉพาะ `flow_id` ไปยังผังเสียงที่เผยแพร่แล้ว สายที่อยู่ในระบบใช้เวอร์ชันเดิมจนจบ
- ผังเสียงเลือกได้เฉพาะคิวที่พร้อมรับสาย และเตือน (ไม่ห้ามเผยแพร่) เมื่อภาษาของไฟล์ไม่ตรงช่อง เพราะเพลงใช้ได้ทุกภาษา
- กล่องเสียงมี เปิดเสียง เมนูกดปุ่ม และรับตัวเลข แต่ละช่องเลือกได้หลายไฟล์ต่อภาษาและฟังได้ในตัวแก้ผัง สวิตช์ข้อมูลอ่อนไหวของกล่องรับตัวเลขตั้งที่ตัวแปร ไม่ใช่ที่กล่อง เพื่อไม่ให้ตัวเลขถูกเก็บหรือส่งให้ Agent
- ลำดับความสำคัญของคิวไม่แสดงในผังเสียง เพราะการจ่ายสายยังไม่ใช้ค่านี้
- ทดลองเดินผังจำลองการโทร: เปิดเสียง กดแป้น ปล่อยให้หมดเวลา และเลือกคำตอบของคิว เสียงที่กดข้ามไม่ได้จะเดินต่อเอง
- ไฟล์ส่งออกของผังเสียงมีชื่อไฟล์เสียงแต่ไม่มีตัวเสียง ตอนนำเข้าจับคู่ตามชื่อและภาษา ที่เหลือให้ Admin เลือก

ผลทดลองสายจริงบน Solo (3e, 15 ธันวาคม 2569, tag `245cef3ecc5d`): ลูกค้าจำลอง 0810000004 โทร 021000011 (เบอร์ 2002) ด้วย `scripts/solo-voice-flow-trial.sh`

| กรณี                                    | ผล                                                                          |
| --------------------------------------- | --------------------------------------------------------------------------- |
| ไม่กดอะไร                               | เมนูถูกถามสองครั้ง แล้วเล่นเสียงลาและวางสาย                                 |
| กด 1 ใส่เลข `1234#` แล้ววางสายระหว่างรอ | ได้เลขครบ เข้าคิว Managed Line เสียงรอวนซ้ำ งานจบเป็น `ABANDONED`           |
| กด 1 ใส่เลข `5678#` แล้ว Agent รับสาย   | เสนอสายให้ Agent 1000 รับผ่าน D-Phone ลูกค้าได้ยินเสียงหลังรับ และปิดงานได้ |

- เทียบเสียงที่ลูกค้าบันทึกไว้กับไฟล์ต้นฉบับแล้วตรงกัน (เสียงทักทาย เสียงรอ และในกรณีไม่กดอะไร เสียงเมนูกับเสียงลา)
- รอในคิวจนครบ 60 วินาทีโดย Agent ไม่รับ ระบบวางสายด้วยเหตุผล `QUEUE_WAIT_EXCEEDED` (เกิดจากรอบทดลองที่ชุดทดลองกดรับเร็วเกินไป)
- พบว่าหน้ารับสายไม่แสดงตัวแปรที่ตั้งให้ Agent เห็น (แชตแสดงอยู่แล้ว) แก้ให้แสดงใต้แถบสายตั้งแต่สายดัง ยืนยันบน Solo แล้วในรอบถัดไปด้านล่าง
- D-Phone แสดงข้อมูลจากผังบนหน้าสาย (คอมและมือถือ) รุ่นคอมทดลองสายจริงบน Solo ผ่าน 16 ธันวาคม 2569: ใส่เลข `5678#`
  แล้วหน้าสายแสดงเลขภายในประมาณครึ่งวินาทีหลังสายดัง อยู่จนจบสาย และล้างเมื่อวาง ส่วนมือถือตรวจบน emulator ด้วยข้อมูลจำลอง
- D-Phone แสดงเบอร์ผู้โทรของสายลูกค้าแล้ว (#1285, #1286) รุ่นคอมทดลองสายจริงบน Solo `6f19e7fa1d0f` ผ่าน 16 ธันวาคม 2569:
  `0810000004` และ `+66810000004` แสดงถูกทั้งตอนดังและตอนคุย
- D-Phone มือถือ (Android emulator, โค้ดจาก main) ทดลองสายจริงบน Solo `ef12c65dba6e` ผ่าน 16 ธันวาคม 2569: ทั้งสองเบอร์
  และเลขจากผัง `5678` แสดงถูกตอนดัง ตอนคุย และตอนสรุปผล รับ วาง และบันทึกผลจากมือถือได้
  ตอนทดลองต่อ SIP ผ่านที่อยู่ UAT ภายในแทน `phone.secodev.app` เพราะไฟร์วอลล์ของออฟฟิศเปลี่ยนใบรับรองซึ่ง emulator ไม่เชื่อ
  ยังไม่ได้ฟังเสียงและยังไม่ได้ลองบนเครื่องจริง
  มือถือแสดงเมื่อรับงานบนมือถือเครื่องนั้น ถ้ารับงานใน Workspace ให้ดูใน Workspace

ผลทดลองรอบถัดไป (16 ธันวาคม 2569): สามข้อแรกบน tag `5cc19e264477` ซึ่งโค้ดเสียงของผังเหมือนกับ `ef4041d46553` ข้อสุดท้ายบน `ef4041d46553`

| กรณี                                                                  | ผล                                                                                                         |
| --------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| restart Telephony ระหว่างเมนู และอีกครั้งระหว่างรอในคิว (สายเดียวกัน) | สายไม่หลุด กดเมนูและใส่เลขต่อได้ เสียงรอไม่ขาด วางสายแล้วงานเป็น `ABANDONED`                               |
| 6 สายพร้อมกัน ใส่เลขคนละเลข                                           | เข้าคิวครบ 6 สาย เลขไม่ปนกัน                                                                               |
| ตัวแปรตั้งเป็นข้อมูลอ่อนไหว                                           | ผลการทำงานแสดง `[MASKED]` ค้นทั้งฐานข้อมูล log ของทุก service และ event ล่าสุดใน Kafka ไม่พบเลขที่ลูกค้ากด |
| Agent รับสายหลังลูกค้าใส่เลข `5678#`                                  | Workspace แสดงเลขใต้แถบสาย ทั้งระหว่างสายและตอนสรุปผล                                                      |

- หกสายวางพร้อมกันจาก Asterisk เครื่องเดียว เป็นการตรวจว่าข้อมูลไม่ปนกัน ไม่ใช่การวัดกำลังรองรับ

แก้ตาม code-reviewer ทั้ง lane (16 ธันวาคม 2569 ขึ้น Solo แล้ว tag `242400740b37`):

- กล่องที่ทำงานพังส่งสายเข้าคิวของเบอร์ทันทีและ log ไว้ แทนการลองซ้ำทุกวินาทีขณะลูกค้าได้ยินแต่ความเงียบ
- สายในผังที่ node ไม่กลับมา ถูกปิดโดย node อื่นของ tenant หลังครบเวลา 5 นาที และเลขอ่อนไหวถูก mask
- ลบไฟล์เสียงไม่ได้ขณะมีสายรอคิวที่ยังต้องเล่นไฟล์นั้น
- หลัง restart ตรวจทุกสายจากผังว่าลูกค้ายังอยู่ แม้มี event มาก่อน

หลังขึ้นรุ่นนี้ทดลองสายจริงซ้ำทุกกรณีและผ่าน และเพิ่มกรณีลูกค้าวางสายขณะ Telephony ดับ: งานปิดเป็น `ABANDONED` เองใน 4 วินาทีหลังเปิดกลับ กรณีกล่องพัง, node หายถาวร และลบไฟล์เสียงขณะมีสายรอ พิสูจน์ด้วย integration test เท่านั้น

ลำดับการขึ้นและถอยรุ่นของผังเสียง:

- ขึ้น: migration → API → Telephony แล้วจึงผูกเบอร์กับผัง เพราะ API รุ่นก่อนหน้าจะหยิบ run ของสายเสียงไปเดินแบบแชต
- ถอย: ปิด `FLOWS` ที่ Telephony ด้วยรุ่นปัจจุบันก่อน รอให้สายในผังถูกส่งเข้าคิวของเบอร์ แล้วจึงถอย Telephony กับ API ถ้าถอยทันที รุ่นเก่าจะไม่รู้จักสายที่ยังอยู่ในผังและปล่อยให้เงียบจนครบเวลา

### 5.9 ผู้ร่วมสนทนาอัตโนมัติ (รอบ 4–5)

"บอต", "AI agent", "virtual agent" ต่างกันข้างใน แต่ที่ขอบเหมือนกัน: ผังยกบทสนทนาให้ชั่วคราว → คุยกับลูกค้าหลายรอบ → คืนผลพร้อมบริบท
จึงใช้กล่องเดียวกับสัญญาเดียว

**กติกา**

- ผังเป็นเจ้าของเส้นทาง ผู้ร่วมสนทนา **เลือกคิวหรือโอนเองไม่ได้** คืนได้แค่ผล + ข้อเสนอ (เช่น `intent`) — ต่างจาก voice bot ของ Zoom ที่ REFER ไปคิวเอง
- ข้อความที่คุยกับลูกค้าเขียนลง message ของงานเดียวกัน (ผู้ส่งชนิดใหม่ `BOT`) Agent และ QM เห็นต่อเนื่อง
- นาฬิกาอยู่ที่ตัวรันผัง: ต่อรอบ, รวมทั้ง session, จำนวนรอบสูงสุด — เงียบหายก็ออกทาง `timeout` (Zoom ไม่ระบุกรณีนี้)
- ส่งออกเฉพาะตัวแปรที่กล่องระบุ และ **ลบข้อมูลส่วนบุคคลตามชนิดที่ tenant ตั้ง** ก่อนส่งให้ผู้ร่วมสนทนาภายนอก (แนวเดียวกับ Virtual Agent ของ Zoom)
- ตรวจ Contact Governance ก่อนเริ่ม session · นับโควตา session ต่อเดือน (ADR-013)

**สัญญา v1** — ตัวรันผังส่ง (HTTP POST ลง HMAC):

```jsonc
{
  "protocol": "dc.participant.v1",
  "sessionId": "…",
  "interactionId": "…",
  "channel": "WEBCHAT",
  "turn": 1,
  "event": "start", // start | message | end
  "inputs": { "customerName": "…", "topic": "…" }, // เฉพาะ start
  "message": { "type": "text", "text": "…" },
  "language": "th",
  "deadlineMs": 20000,
}
```

ผู้ร่วมสนทนาตอบในเวลา หรือตอบ `202` แล้ว POST กลับทาง callback ของ session:

```jsonc
{
  "sessionId": "…",
  "turn": 1,
  "messages": [
    { "type": "text", "text": "…" },
    { "type": "quickReplies", "options": ["…"] },
  ],
  "status": "continue", // continue | resolved | handoff | failed
  "outputs": { "intent": "billing", "verified": true },
  "handoff": { "reason": "customer_request", "summary": "…" },
  "sources": [{ "articleId": "…" }],
  "confidence": 0.82,
}
```

คีย์ทำซ้ำ `(sessionId, turn)` · รับกลับเฉพาะ `outputs` ที่กล่องประกาศและชนิดตรง · `handoff.summary` แสดงให้ Agent ตอนรับงาน

**ชนิด**

| ชนิด            | คืออะไร                                                                                                                            | รอบ                                                                             |
| --------------- | ---------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------- |
| `SIMULATOR`     | ตัวจำลองตามสคริปต์ ใช้ทดสอบและเป็น contract test กลาง                                                                              | 4                                                                               |
| `EXTERNAL_HTTP` | บอตหรือ AI agent ของลูกค้า/เจ้าอื่น ต่อด้วยสัญญา v1 หรือผ่านตัวแปลงต่อยี่ห้อ                                                       | 4                                                                               |
| `VOICE_SIP`     | voice bot ภายนอก: ผังต่อสายลูกค้าไปปลายทาง SIP ผ่าน trunk ที่มี · ผลกลับทาง callback ของ session · บอตวางขาตัวเอง → สายกลับเข้าผัง | 5                                                                               |
| `BUILT_IN`      | บอตของเราเอง (คลังความรู้ + LLM ตาม ADR-013)                                                                                       | สายงานแยก                                                                       |
| `VOICE_STREAM`  | voice bot ที่รับเสียงสดจากเรา                                                                                                      | หลังมี ASR/TTS ไทยแบบสดที่ผ่านเกณฑ์ voice bot ของ virtual-agent-knowledge.md §7 |

AI agent ที่ลงมือทำงาน (เปิดเคส จองโทรกลับ) เรียก Public API เดิมด้วย service principal ของตัวเอง สิทธิ์และ audit อยู่ที่เดิม
ผลที่ผังต้องใช้ตัดสินกลับมาทาง `outputs` เท่านั้น

รอบ 4 ต้องสร้าง **ทะเบียนปลายทางภายนอก** ขั้นต่ำด้วย (URL, secret, timeout) เพราะ `int_connections` ยังไม่มี — ใช้ร่วมกับกล่อง `api`

### 5.10 ผังเดินต่อหลังเข้าคิว (รอบ 6)

คงเส้นแบ่งเดิม (ตัวแจกงานเป็นเจ้าของการจับคู่) แต่กล่อง `queue` มีทางออกที่ตัวแจกงานแจ้งผลครั้งเดียว:
`overflow` (รอเกิน/คิวเต็ม), `routingFailed` (ไม่มี Agent ที่มี skill, คิวปิด), `completed` (Agent ปิดงาน)
run อยู่สถานะ `SUSPENDED` ระหว่างนั้น · ไม่ต่อเส้น = พฤติกรรมของคิวตามเดิม ซึ่งตรงกับที่ Zoom แนะนำ (ตั้ง overflow ที่คิว ทางออกในผังทับได้)

### 5.11 Flow Designer (รอบ 2)

- อยู่ใน Console · หน้ารายการ: ชื่อ, ตระกูลช่องทาง, สถานะ, จำนวนเวอร์ชัน, แก้ล่าสุด, **จุดเข้าที่ผูก**, แท็บ ผัง / ผังย่อย
- **ใช้โครงของ Journey authoring**: เอกสารผังรูปเดียวกัน, reducer ของคำสั่ง, canvas + outline (ทำทุกอย่างด้วยคีย์บอร์ดได้), แผงค่าตั้ง, diagnostics, เผยแพร่, ผลการรัน
  ส่วนที่ใช้ร่วมย้ายออกเป็น module กลาง Journey กับ Flow ต่างกันที่ชุดกล่องและตัว compile
- เพิ่มจาก Zoom: แผงขวาแท็บ **ค่าตั้ง / ทางออก** (เลือกกล่องถัดไปจาก dropdown), เมนูกล่องแบ่ง พื้นฐาน / ขั้นสูง และแสดงเฉพาะที่ใช้กับช่องทางได้,
  ตัวเลือกเวอร์ชันบนหัว, แผงตัวแปร, สรุปคิวในแผงของกล่อง `queue`
- ผังของ Flow ใหญ่กว่า Journey (หลายสิบกล่อง) canvas เดิมต้องเพิ่ม pan/zoom และ minimap — งานของ `ux-designer` ก่อนเขียน และ `ui-reviewer` ก่อนส่ง
- **ทดลองเดินผัง**: ป้อนข้อมูลสมมติ (ช่องทาง เวลา ตัวแปร คำตอบของลูกค้า) แล้วเห็นเส้นทางและตัวแปรทีละขั้น
- **เส้นทางของงานจริง**: หน้าประวัติงานแสดง trace จาก `flow_runs`

Journey มีการ review โดยคนที่สองก่อนเผยแพร่ — Flow รอบแรก **ไม่บังคับ** (Zoom ไม่มี) แต่แยกสิทธิ์ แก้ / เผยแพร่ และเก็บ audit

### 5.12 สิทธิ์ การวัดผล

- สิทธิ์: `flow.read`, `flow.write`, `flow.publish`, `flow.bind` (ผูกจุดเข้า) — ค่าเริ่มต้นให้ Tenant Admin
- สิทธิ์ใช้งานตาม licensing.md: `flows.enabled`, `maxPublished`
- วัดผลจาก `flow_runs`: จำนวนงานต่อผัง, จบในผัง / ส่งถึงคิว / ทิ้งกลางทาง, กล่องที่ลูกค้าทิ้งมากสุด, ทางออก error ต่อกล่อง
  รอบ 4 เพิ่ม: อัตราที่ผู้ร่วมสนทนาจบเองได้, เหตุผลที่ส่งต่อ

## 6. การต่อกับระบบอื่น

| ระบบ                                 | Flow ใช้อะไรจากมัน                               | มันได้อะไรจาก Flow                                      | รอบ                       |
| ------------------------------------ | ------------------------------------------------ | ------------------------------------------------------- | ------------------------- |
| ตัวแจกงานแชต / managed voice         | เข้าคิว, สถานะคิวสำหรับ `condition`              | ข้อมูลแนบงาน, priority, skill                           | 1, 3                      |
| Workspace / D-Phone                  | —                                                | ข้อมูลแนบงานและสรุปจากบอตบนหน้ารับงานและแผงบริบท        | 1 (ข้อมูลแนบ), 4 (สรุป)   |
| Visual app (integration-platform §9) | —                                                | `dc:context` เพิ่มข้อมูลแนบงาน (เฉพาะ `showToAgent`)    | เมื่อ visual app ถูกสร้าง |
| Cus360                               | `contact.*`, กล่อง `identify`                    | ผูกงานกับลูกค้าก่อนถึง Agent                            | 6                         |
| Contact Governance                   | ตรวจความยินยอมก่อนส่งข้อมูลให้ผู้ร่วมสนทนาภายนอก | คำขอ "ไม่ให้ติดต่อ" จากผังผ่านกล่อง `api`               | 4                         |
| Case                                 | กล่อง `case` ใช้คำสั่ง `ENSURE_CASE` เดิม        | —                                                       | 6                         |
| นัดโทรกลับ                           | กล่อง `callback` ใช้ `managed-callback` เดิม     | —                                                       | 6                         |
| Journey                              | โครง authoring และ `packages/expression`         | เหตุการณ์จบ run เป็น trigger ของ Journey ได้            | 2 (โครง), 6 (เหตุการณ์)   |
| QM                                   | ASR provider protocol (รับเสียงพูด)              | บทสนทนากับบอตอยู่ใน message/transcript เดียวกัน ตรวจได้ | 4–5                       |
| Agent assist (ADR-014)               | —                                                | สรุปจากบอตเป็นวัตถุดิบของร่างสรุปหลังงาน                | ภายหลัง                   |
| บันทึกเสียง                          | —                                                | ช่วงในผังไม่ถูกบันทึก                                   | 3                         |
| Outbound                             | —                                                | ผังสำหรับสายขาออกที่รับแล้ว (`VOICE_OUTBOUND`)          | ภายหลัง                   |
| รายงาน                               | —                                                | ผลของ run ต่อผัง ต่อกล่อง                               | 2                         |
| Integration platform                 | ทะเบียนปลายทางภายนอก                             | ผู้ใช้รายแรกของทะเบียน                                  | 4                         |
| IAM / audit / licensing              | สิทธิ์, entitlement                              | audit ของผัง                                            | 1                         |

## 7. แผนงาน

สายงาน `integration/flow` · ทุกรอบเปิดใช้ด้วยการผูกจุดเข้ากับผัง (จุดเข้าที่ไม่ผูกทำงานเดิม) จึงทดลองกับ widget หรือเบอร์ทดสอบได้โดยไม่กระทบของจริง

| รอบ                   | ได้อะไร                                                                                            | งานหลัก                                                                                                                                                                                                                                                                           | ขนาด           |
| --------------------- | -------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------- |
| **1 ตัวรันผัง + แชต** | Web chat และ LINE เดินตามผัง: ทักทาย, ถามหัวข้อ, เช็คเวลาทำการ, เข้าคิวที่ถูก หรือปิดนอกเวลา       | `packages/flow-engine` (กล่อง `trigger`, `play`, `collect`, `condition`, `setvar`, `queue`, `end`) · ตาราง §5.2 + RLS · compile + ตรวจผัง · API สร้าง/แก้/เผยแพร่/ผูกจุดเข้า · host ใน api · quick reply ใน widget และ LINE · ตัวอ่านเวลาทำการ · ข้อมูลแนบงานบนหน้ารับงาน · trace | กลาง           |
| **2 Designer**        | Tenant Admin สร้าง แก้ ทดลอง เผยแพร่ผังเอง                                                         | แยกโครง authoring ร่วมจาก Journey · หน้ารายการ + editor (§5.11) · ทดลองเดินผัง · import/export · เส้นทางของงานจริง · ตัวเลขต่อผัง                                                                                                                                                 | ใหญ่           |
| **3 เสียง**           | สายเข้าเดินตามผัง: ทักทาย, เมนูกด, เวลาทำการ, เข้าคิว                                              | งานเตรียม 5 อย่าง (§5.8) · host ใน telephony · หน้าคลังไฟล์เสียง · ทดลองสายจริงบน Solo                                                                                                                                                                                            | ใหญ่           |
| **4 บอตบนแชต**        | เสียบบอต/AI agent ภายนอกเข้าผังแชต                                                                 | สัญญา v1 + contract test + `SIMULATOR` + `EXTERNAL_HTTP` · ทะเบียนปลายทาง · กล่อง `api` · ลบข้อมูลส่วนบุคคล · ความยินยอม + โควตา · สรุปให้ Agent                                                                                                                                  | กลาง           |
| **5 voice bot**       | voice bot ภายนอกบนสายเสียง                                                                         | `VOICE_SIP` ผ่าน trunk + callback ของ session + คืนสายเข้าผัง · ตัวจำลอง voice bot                                                                                                                                                                                                | กลาง           |
| **6 ส่วนเสริม**       | ผังเดินต่อหลังคิว, ผังย่อย, ตารางข้อมูล, ระบุตัวลูกค้า, โทรกลับ, ฝากข้อความ, โอนออก, แบบสำรวจ, เคส | ทีละกล่องตามโมดูลที่พร้อม                                                                                                                                                                                                                                                         | แยกเป็นงานย่อย |

รอบ 3 กับรอบ 4 ไม่แตะไฟล์ชุดเดียวกัน (telephony กับ api) ทำพร้อมกันเป็นสองสายงานได้ตามกติกา
บอตของเราเอง + คลังความรู้ (ADR-013) เป็นสายงานแยกหลังรอบ 4

### เกณฑ์รับงานรอบ 1

- widget ที่ผูกผัง: ลูกค้าเห็นคำทักทายจากผัง → เลือกหัวข้อ → เข้าคิวตามหัวข้อ → Agent รับงานและเห็นหัวข้อที่ลูกค้าเลือก
- LINE ที่ผูกผังเดินเส้นเดียวกัน quick reply แสดงเป็นปุ่มของ LINE
- นอกเวลาทำการ: ได้ข้อความนอกเวลา งานปิดโดยไม่เข้าคิว และรายงานแยกได้ว่าเป็นงานที่จบในผัง
- ลูกค้าไม่ตอบจนหมดเวลา / พิมพ์ไม่ตรงตัวเลือก → เดินทางออกที่ผังกำหนด · กล่องพัง → ทางสำรอง · ทางสำรองพัง → คิวเดิมของจุดเข้า ไม่มีงานที่ค้างโดยไม่มีเจ้าของ
- เผยแพร่เวอร์ชันใหม่ระหว่างมีแชตค้างในผัง: แชตค้างใช้เวอร์ชันเดิม
- api restart ระหว่างรอคำตอบ: แชตเดินต่อได้ · ข้อความซ้ำไม่ทำให้ผังเดินซ้ำ
- tenant หนึ่งอ่าน แก้ หรือรันผังของอีก tenant ไม่ได้ (ทดสอบ RLS)
- เผยแพร่ผังที่มีทางออกว่างหรือไม่มีทางสำรองไม่ได้
- widget และ LINE channel ที่ไม่ผูกผังทำงานเหมือนเดิมทุกประการ
- ทดลองทั้งเส้นบน Solo ด้วย widget ทดสอบ

### ความเสี่ยง

| ความเสี่ยง                                                  | การรับมือ                                                                               |
| ----------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| ผังที่ลูกค้าสร้างทำให้งานค้างหรือลูกค้าถูกตัด               | ตรวจผังก่อนเผยแพร่ (§5.3), เพดานตอนรัน, ทางสำรองสุดท้ายคือคิวเดิมของจุดเข้า             |
| ตัวรันผังแทรกในเส้นทางรับข้อความ/รับสายที่ทำงานอยู่         | จุดเข้าที่ไม่ผูกผังไม่ผ่านโค้ดใหม่เลย · ทดสอบ restart และ event ซ้ำตั้งแต่รอบ 1         |
| เสียง: รับสายก่อนเข้าคิวเปลี่ยนประสบการณ์และค่าโทรของลูกค้า | แจ้งในหน้าผูกจุดเข้า · เบอร์ที่เข้าคิวตรงไม่เปลี่ยน                                     |
| เสียง: แตะ managed runtime ที่เพิ่งนิ่ง                     | policy สำหรับสายที่รับแล้วเป็นของใหม่แยกจาก v1 · ทดลองบนเบอร์ทดสอบของ Solo ก่อน         |
| แยกโครง authoring จาก Journey ทำ Journey พัง                | ย้ายโดยไม่เปลี่ยนพฤติกรรม ใช้ test ของ Journey เดิมเป็นตัวกัน                           |
| บอตภายนอกช้า ล่ม หรือได้ข้อมูลเกิน                          | นาฬิกาอยู่ที่ตัวรันผัง, ทางออก `timeout` บังคับต่อ, ส่งเฉพาะที่ระบุ + ลบข้อมูลส่วนบุคคล |
| migration บนฐานร่วม                                         | พัฒนาบนฐานแยก `dcontact_flow` · ขึ้น Solo รอ owner ตามกติกา                             |

## 8. สมมติฐานที่เลือกแทน owner (ย้อนกลับได้ ยังไม่ได้ตัดสินรายข้อ)

- ผังผูกกับ **ตระกูลช่องทาง** (`VOICE` หรือ `CHAT`) ไม่ใช่รายช่องทาง เพราะ web chat กับ LINE ใช้ตัวแจกงานชุดเดียวกัน — ต่างจาก ADR-007 ข้อ 6 และจาก Zoom ที่แยกรายแอป
- Flow Designer ใช้โครงของ Journey ไม่ใช้ React Flow
- เผยแพร่ผังไม่ต้องมีผู้ตรวจคนที่สอง
- จุดเข้าผูกผังด้วยคอลัมน์ในแถวตั้งค่าเดิม
- งานในผังใช้สถานะ `QUEUED` กับคิวว่าง ไม่เพิ่มสถานะงานใหม่

## 9. เอกสาร

- [ADR-042](../adr/042-flow-runtime-and-automation-participants.md) — เขียนแล้ว แทน ADR-007 ข้อ 3, 4, 5, 6, 8 และขยาย ADR-013 ข้อ 1
- ADR-007, ADR-013, `docs/flow-engine.md` และ `docs/virtual-agent-knowledge.md` มีหมายเหตุชี้ ADR-042 แล้ว
- ยังต้องแก้เนื้อหาตอนเริ่มรอบที่เกี่ยวข้อง: `docs/flow-engine.md` §4, §5, §7, §9, §12 (รอบ 1–2) และ `docs/virtual-agent-knowledge.md` §4 (รอบ 4)

## 10. ข้อยุติ owner (13 ธันวาคม 2569)

owner เลือกตัวเลือก ก ทั้งหกข้อ และให้เขียน ADR-042 โดยยังไม่เริ่มงานโค้ด

| #   | คำถาม                         | ที่เลือก                                                          | ทางที่ไม่เลือก                                                                            |
| --- | ----------------------------- | ----------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| 1   | รอบ 1 เริ่มที่ช่องทางไหน      | แชต (web chat + LINE) แล้วทำเสียงเป็นรอบ 3                        | เสียงก่อน                                                                                 |
| 2   | บอต/AI agent                  | สัญญากลาง + ตัวจำลอง + ต่อบอตภายนอกก่อน บอตของเราเองเป็นสายงานแยก | ทำบอต + คลังความรู้ของเราเองก่อน                                                          |
| 3   | เสียงไทยในผังเสียง            | ไฟล์เสียงที่อัปโหลดก่อน TTS เสียบทีหลัง                           | TTS ไทยตั้งแต่รอบเสียง                                                                    |
| 4   | ผังเดินต่อหลังเข้าคิว (§5.10) | รับแนวนี้ ทำรอบ 6                                                 | ผังจบที่คิวเสมอ                                                                           |
| 5   | Script เต็มรูปแบบ Zoom        | ไม่ทำ                                                             | เปิดให้เขียน JavaScript ในผัง                                                             |
| 6   | "visual agent" ในคำสั่ง       | Virtual Agent / บอต (§5.9)                                        | Visual app ที่ฝังในหน้าจอ Agent — ยังต่อได้ผ่านข้อมูลแนบงานเมื่อ visual app ถูกสร้าง (§6) |

สมมติฐานใน §8 owner ยังไม่ได้ตัดสินรายข้อ บันทึกใน ADR-042 ว่าเป็นรายละเอียดที่ Lead เลือกและย้อนกลับได้

## แหล่งอ้างอิง

- Zoom Contact Center ของ OSD — Flows, flow editor, Variables, Integrations, Virtual Agents (ดู 13 ธ.ค. 2569)
- [Zoom — Flows](https://library.zoom.com/business-services/zoom-contact-center/zoom-customer-experience/zoom-contact-center-components/flows)
- Zoom support: [managing flows](https://support.zoom.com/hc/en/article?id=zm_kb&sysparm_article=KB0060866),
  [using flows](https://support.zoom.com/hc/en/article?id=zm_kb&sysparm_article=KB0061955),
  [Collect Input](https://support.zoom.com/hc/en/article?id=zm_kb&sysparm_article=KB0065278),
  [Condition](https://support.zoom.com/hc/en/article?id=zm_kb&sysparm_article=KB0065873),
  [Route To](https://support.zoom.com/hc/en/article?id=zm_kb&sysparm_article=KB0063774),
  [Bot](https://support.zoom.com/hc/en/article?id=zm_kb&sysparm_article=KB0058803),
  [Script](https://support.zoom.com/hc/en/article?id=zm_kb&sysparm_article=KB0066773),
  [HTTP call](https://support.zoom.com/hc/en/article?id=zm_kb&sysparm_article=KB0066375),
  [Set variables](https://support.zoom.com/hc/en/article?id=zm_kb&sysparm_article=KB0059046),
  [variables](https://support.zoom.com/hc/en/article?id=zm_kb&sysparm_article=KB0059058),
  [flow versions](https://support.zoom.com/hc/en/article?id=zm_kb&sysparm_article=KB0059511),
  [debug](https://support.zoom.com/hc/en/article?id=zm_kb&sysparm_article=KB0059448),
  [import/export](https://support.zoom.com/hc/en/article?id=zm_kb&sysparm_article=KB0062848)
- [Zoom — Integrate third-party chatbots](https://developers.zoom.us/docs/contact-center/library/guides/chatbot/)
- [Zoom — Voice Bot widget in a call flow](https://developers.zoom.us/docs/contact-center/library/guides/3p-voicebot/zcc-config) ·
  [data mapping](https://developers.zoom.us/docs/contact-center/library/guides/3p-voicebot/data-mapping/)
- [Zoom — Realtime Media Streams for Contact Center](https://developers.zoom.us/docs/rtms/contact-center/)
- [Zoom — Virtual Agent 2.0](https://investors.zoom.us/news-releases/news-release-details/zoom-unveils-virtual-agent-20-power-smarter-autonomous-customer)
