# D-Phone Device protocol v1

ช่องทางระหว่าง external softphone ("เครื่อง") กับ Device Hub ตาม [ADR-039](adr/039-dphone-device-hub.md) ติดตามงานที่ [#1100](https://github.com/Kitti-Nualsalee/dcontact/issues/1100)
โค้ดอ้างอิงอยู่ใน `packages/device-protocol` (`protocol.ts` คือ schema, `contract.ts` คือ contract test, `simulator.ts` คือ Device simulator)

## การเชื่อมต่อ

- WSS ที่ `/api/v1/voice-devices/socket` บน host ของ API (dev ใช้ `ws://localhost:3000` ได้)
- หนึ่ง frame คือ JSON object หนึ่งตัว ขนาดไม่เกิน 16 KiB มี field `type` เสมอ
- frame แรกของเครื่องต้องเป็น `hello` ภายใน 10 วินาที
- เครื่องส่ง `heartbeat` ตามช่วงที่ Hub บอกใน `welcome` (ค่าเริ่มต้น 15 วินาที) ถ้า Hub ไม่ได้รับ frame ใดเลย 45 วินาที Hub ปิดด้วย 4408
- เครื่องหนึ่งเครื่อง (`deviceId`) ต่อได้ทีละ socket ต่อใหม่แล้ว socket เดิมถูกปิดด้วย 4409

## เวอร์ชัน

`hello.protocol = { major, minor }` Hub รับเฉพาะ major เดียวกัน (1) minor ที่ใหม่กว่ารับได้และ Hub ตอบด้วย minor ของตัวเอง
การเพิ่ม field หรือ `type` ใหม่ที่เครื่องรุ่นเก่าละเลยได้เป็นการเพิ่ม minor ส่วนการเปลี่ยนความหมายเป็นการเพิ่ม major
เครื่องต้องละเลย frame ที่มี `type` ที่ไม่รู้จักและไม่ปิดการเชื่อมต่อ

## Frame จากเครื่อง

| `type` | field | ความหมาย |
| --- | --- | --- |
| `hello` | `protocol`, `accessToken`, `deviceId?`, `kind`, `label`, `appVersion`, `capabilities` | แนะนำตัว `deviceId` ไม่ส่งในครั้งแรก Hub ออกให้ใน `welcome` และเครื่องเก็บไว้ใช้ครั้งต่อไป |
| `auth.refresh` | `accessToken` | ต่ออายุ token ก่อนหมด token ต้องเป็นของ user และ tenant เดิม |
| `status` | `sip`, `microphone`, `call`, `muted` | สถานะทั้งชุดทุกครั้งที่เปลี่ยน และหลัง `welcome` |
| `heartbeat` | — | บอกว่ายังอยู่ |
| `ack` | `commandId`, `ok`, `reason?` | ตอบรับคำสั่งทุกคำสั่งครั้งเดียว `reason` เป็นรหัสตัวพิมพ์ใหญ่ เช่น `NO_RINGING_CALL` |
| `credentials.request` | `requestId` | ขอ SIP credential ของ lease ที่เครื่องแนบอยู่ ถ้าไม่ได้แนบแต่ `welcome.phoneLine` เป็นจริง จะได้ credential ของสาย Phone (1.2) |
| `push.token` | `token` (string หรือ `null`) | (1.3, [#1112](https://github.com/Kitti-Nualsalee/dcontact/issues/1112)) token FCM ของมือถือ ให้ Telephony ปลุกเครื่องที่อยู่เบื้องหลังเมื่อมีสาย Phone เข้า `null` = ไม่มีแล้ว (ปิดการแจ้งเตือน) Hub เก็บเฉพาะของเครื่อง `mobile` ที่ connection นี้ถือ เครื่องส่งเฉพาะเมื่อ `welcome.protocol.minor` ≥ 3 |

ค่าที่ใช้ได้:

- `kind`: `desktop`, `mobile`, `chrome-extension`, `simulator`
- `capabilities`: `sip`, `mute`, `audio-devices`, `push`, `dtmf-info` (เพิ่มใน 1.1, [#1113](https://github.com/Kitti-Nualsalee/dcontact/issues/1113): เครื่องส่งแป้นตัวเลขเป็น SIP INFO เท่านั้น API จึงให้ FreeSWITCH สร้างขาไปเครื่องนั้นด้วย `dtmf_type=info` ขณะที่เครื่องนี้เป็นเครื่องเสียงที่ใช้งาน) ตั้งแต่ 1.1 Hub ข้าม capability ที่ไม่รู้จักแทนการปฏิเสธ hello แต่ Hub รุ่น 1.0 ยังปฏิเสธ (ปิดด้วย 4400 และเครื่องจะต่อใหม่ไปเรื่อย ๆ) จึงต้องขึ้น API ก่อนแอปมือถือ
- `sip`: `UNREGISTERED`, `REGISTERING`, `REGISTERED`, `FAILED`
- `microphone`: `UNKNOWN`, `READY`, `DENIED`, `MISSING`
- `call`: `IDLE`, `RINGING`, `ACTIVE`

## Frame จาก Hub

| `type` | field | ความหมาย |
| --- | --- | --- |
| `welcome` | `protocol`, `deviceId`, `heartbeatIntervalMs`, `attachedLeaseId`, `phoneLine?` | ยอมรับเครื่อง และบอกว่าเครื่องแนบกับ lease อยู่หรือไม่ `phoneLine` (1.2, [#1112](https://github.com/Kitti-Nualsalee/dcontact/issues/1112)) = ผู้ใช้มี `phone.use` เครื่องลงทะเบียนสาย Phone ของตัวเองเมื่อไม่ได้แนบ lease |
| `attached` | `leaseId` | Agent เลือกเครื่องนี้เป็นเครื่องเสียงที่ใช้งาน เครื่องควรขอ SIP credential แล้วลงทะเบียน |
| `detached` | `reason` | เครื่องไม่ใช่เครื่องเสียงที่ใช้งานแล้ว (`released`, `switched`, `lease_closed`, `revoked`) เครื่องต้องถอนการลงทะเบียน SIP |
| `command` | `commandId`, `action`, `interactionId` | คำสั่งจาก Softphone control: `accept`, `reject`, `hangup`, `mute`, `unmute` |
| `credentials` | `requestId`, `lease` | SIP credential (รูปเดียวกับ `GET /api/v1/workspace/agent/sip-credentials`) |
| `credentials.denied` | `requestId`, `code` | ขอ credential ไม่ได้ เช่น `DEVICE_NOT_ATTACHED`, `SIMULATOR_NO_SIP`, `PHONE_LINE_UNAVAILABLE` (tenant ไม่มี `module_phone` หรือบัญชีถูกปิด) |
| `offer` | `interactionId`, `queueName`, `expiresAt` | สงวนไว้สำหรับการปลุกเครื่องในรอบมือถือ รอบแรก Hub ยังไม่ส่ง |
| `offer.cancel` | `interactionId` | สงวนไว้เช่นกัน |
| `error` | `code` | ส่งก่อนปิด socket เพื่อบอกสาเหตุ |

## รหัสปิด socket

| รหัส | ชื่อ | เครื่องต่อใหม่เองได้ไหม |
| --- | --- | --- |
| 4400 | INVALID_MESSAGE | ได้ หลังแก้ตัวเอง |
| 4401 | INVALID_AUTH | ไม่ได้ ต้อง login ใหม่ |
| 4403 | FORBIDDEN | ไม่ได้ ถ้า `error` ก่อนปิดเป็น `DEVICE_LIMIT` แปลว่ามีเครื่องครบ 10 เครื่องแล้ว ต้องเพิกถอนเครื่องอื่นก่อนแล้วให้ผู้ใช้กดเชื่อมต่อใหม่ |
| 4408 | HEARTBEAT_TIMEOUT | ได้ |
| 4409 | REPLACED | ไม่ได้ มีการเชื่อมต่อใหม่ของเครื่องเดียวกัน |
| 4410 | REVOKED | ไม่ได้ เครื่องถูกเพิกถอน |
| 4426 | UNSUPPORTED | ไม่ได้ ต้องอัปเดตแอป |

## ใครเพิกถอนเครื่องได้

| ผู้ใช้ | หน้าจอ | API |
| --- | --- | --- |
| Agent | Workspace แผง Softphone | `POST /api/v1/workspace/agent/voice-devices/:deviceId/revoke` |
| ผู้ใช้ที่มี `phone.use` (ไม่ต้องเป็น Agent) | Workspace หน้าโทรศัพท์ ปุ่ม "D-Phone ของฉัน" | `GET /api/v1/phone/devices`, `POST /api/v1/phone/devices/:deviceId/revoke` |
| Admin ทำแทนผู้ใช้ใน tenant เดียวกัน รวมบัญชีที่ปิดแล้ว | Console บุคลากร หน้ารายละเอียดบัญชี | `GET /api/v1/tenant-voice/people/users/:userId/devices`, `POST .../devices/:deviceId/revoke` |

- ทุกทางเขียน `agent_voice_device_events` action `REVOKED` ถ้าทำจากหน้าบุคลากร `actor_user_id` คือ Admin ที่สั่ง (รวมกรณีเครื่องของ Admin เอง) ถ้าว่างคือเจ้าของเพิกถอนเองหรือระบบเป็นผู้บันทึก
- ถ้าเครื่องแนบกับ lease และมีงานลูกค้าค้าง ระบบปฏิเสธด้วย `VOICE_DEVICE_BUSY` ทุกทาง สาย Phone ไม่ขวางการเพิกถอน
- หลังเพิกถอน สาย Phone ใหม่จะไม่ไปที่เครื่องนั้น แต่ server ไม่ได้ตัดสาย Phone ที่กำลังดังหรือคุยอยู่ (ต่างจากการปิดบัญชี) สายนั้นขึ้นกับแอปที่ได้รับ 4410
- ลำดับ deploy: migration `20270101090000_voice_device_event_actor` ก่อน API เพราะ API รุ่นใหม่เขียนคอลัมน์นี้ทุกครั้งที่บันทึกเหตุการณ์ของเครื่อง
- การเพิกถอนไม่ได้ออกจากระบบให้ เครื่องที่ยังมี token ใช้ได้กดลงทะเบียนเป็นเครื่องใหม่ได้ ถ้าเครื่องหายต้องปิดบัญชีด้วย

## กติกาของคำสั่ง

- คำสั่งมาจาก Softphone control ผ่าน API ไม่มีช่องทางอื่น Hub ส่งคำสั่งถึงเฉพาะเครื่องที่แนบกับ lease ของ user เดียวกันใน tenant เดียวกัน
- `ack` บอกว่าเครื่องได้รับและทำตามแล้วหรือไม่ ไม่ใช่ผลของสาย สถานะสายยังมาจาก Router
- รับสายและปฏิเสธสาย: Hub รับคำสั่งแรกต่อ Interaction คำสั่งซ้ำได้ผลเดิม
- วางสายของคิว managed ทำที่ server (managed runtime สร้าง `call.hangup` ให้ telephony) Hub ไม่ส่ง `hangup` ไปเครื่องสำหรับสายแบบนี้ สายแบบอื่นส่ง `hangup` ให้เครื่องวางเอง

## Contract test และตัวจำลอง

- `DEVICE_CONTRACT_CASES` ใน `contract.ts` เปิด Hub จำลองแล้วตรวจเครื่อง: ส่ง `hello` เป็น frame แรก, รายงานสถานะหลัง `welcome`, ส่ง heartbeat ตามช่วง, ตอบ `ack` ครั้งเดียวต่อคำสั่ง, ปฏิเสธพร้อมรหัส, ละเลย frame ที่ไม่รู้จัก และไม่ต่อใหม่หลัง 4426
- เครื่องทุกชนิดต้องผ่านชุดนี้ ตัวอย่างการเรียกอยู่ใน `contract.test.ts`
- Device simulator ใช้จาก CLI ได้:

```bash
DEVICE_ACCESS_TOKEN=<token ของ Agent> pnpm --filter @d-contact/device-protocol simulate --url ws://localhost:3000/api/v1/voice-devices/socket
```

  กด `r` ให้มีสายเข้า `a` รับเอง `h` วางเอง `q` ออก
- Hub รับเครื่องชนิด `simulator` เฉพาะเมื่อ API ตั้ง `DEVICE_HUB_SIMULATOR=on` และ `NODE_ENV` ไม่ใช่ `production` และไม่ออก SIP credential ให้ตัวจำลอง
