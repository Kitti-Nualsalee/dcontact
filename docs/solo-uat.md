# UAT แบบ D-Contact Solo

UAT สำหรับให้ dev ทดสอบตามแบบ D-Contact Solo ([voice-network-deployment.md](voice-network-deployment.md), [ADR-038](adr/038-single-voice-stack-tenant-trunks.md)) ติดตามที่ #923 ไม่ใช้ทำ load test และไม่ใช่หลักฐานว่ารับ 100 Agent ได้

## เครื่อง

| IP | hostname | บทบาท | สเปก |
| --- | --- | --- | --- |
| 192.168.31.206 | `nginx-dcontact` | voice: nginx (TLS), Kamailio, FreeSWITCH | 2 vCPU · 7.4 GB · root 28 GB |
| 192.168.31.207 | `docker-dcontact` | app: API, Router, Telephony, QM worker (เปิดด้วย profile), Console, Workspace, Keycloak, Redpanda, Redis, object storage, Mailpit | 2 vCPU · 7.4 GB · root 97 GB |
| 192.168.31.208 | `postgresql-dcontact` | data: PostgreSQL 16 (ฐาน `dcontact`, `keycloak`, `dcontact_voice_edge`) | 2 vCPU · 3.4 GB · root 28 GB |

ทุกเครื่องเป็น Ubuntu 26.04 บัญชี `osdadmin` เข้าด้วย SSH key และ sudo ไม่ใช้รหัสผ่าน

## โดเมน

| โดเมน | ใช้ทำอะไร |
| --- | --- |
| `dcontact-solo-uat.osd.co.th` | Console, `/api`, `/auth` (Keycloak) |
| `dcontact-solo-workspace-uat.osd.co.th` | Workspace และ `/sip-ws` ของ D-Phone |
| `dcontact-solo-media-uat.osd.co.th` | signed URL ของไฟล์เสียงที่ ASR provider ดาวน์โหลด (`SOLO_MEDIA_HOST`) รับเฉพาะ VM app |
| `dcontact-solo-asr-uat.osd.co.th` | ASR provider ตาม [qm-asr-provider-protocol.md](qm-asr-provider-protocol.md) ตอนนี้เป็น simulator (`SOLO_ASR_HOST`) รับเฉพาะ VM app |

สองชื่อแรกชี้ที่ 192.168.31.206 ส่วนชื่อของ QM ไม่ต้องมีใน DNS เพราะ container ของ QM และ simulator ชี้ไป 192.168.31.206 ด้วย `extra_hosts` cert จริงคือ `star.osd.co.th` วางที่ `/opt/dcontact-solo/voice/tls/server.crt` และ `server.key` ถ้ายังไม่มี `solo-uat.sh voice` สร้าง cert self-signed ชั่วคราวให้ ซึ่ง browser จะเตือนก่อนเข้า

## เส้นทาง

- ผู้ใช้ → nginx บน VM voice (443) → web (Caddy) บน VM app :8080 → API, Keycloak หรือไฟล์ของ Console/Workspace
- D-Phone → nginx `/sip-ws` → FreeSWITCH WSS `127.0.0.1:7443` แล้วเสียงวิ่งตรงระหว่าง browser กับ VM voice (UDP 16384–16683)
- สายจำลอง → Kamailio (5060) → FreeSWITCH profile `pstn-sim` (5080) → park ให้ Router ตาม [voice-edge.md](voice-edge.md)
- Telephony บน VM app → ESL ของ FreeSWITCH (8021) ส่วน FreeSWITCH เรียก directory ของ API ที่ web :8080 `/internal/*`
- Kamailio อ่านตาราง trunk/เบอร์จาก `dcontact_voice_edge` ด้วย `kamailio_ro`
- เสียงบันทึก (เฉพาะคิว legacy 2000/2001): FreeSWITCH เขียน WAV ลง `/srv/dcontact-solo/recordings` บน VM voice ซึ่ง export ด้วย NFSv4 ให้ VM app เท่านั้น VM app mount แบบ systemd automount ที่ `/mnt/dcontact-solo/recordings` และ bind `/mnt/dcontact-solo` เข้า Telephony Telephony ส่งไฟล์เข้า bucket `recordings` ใน object storage หลังวางสาย

## ขึ้นระบบ

รันจากเครื่อง operator ที่ root ของ repository:

```bash
SOLO_SIM_TRUNK_IP=<IP ของเครื่องที่ใช้เป็นสายจำลอง> bash infra/solo/bin/solo-uat.sh init-env
bash infra/solo/bin/solo-uat.sh build
bash infra/solo/bin/solo-uat.sh data
bash infra/solo/bin/solo-uat.sh app
bash infra/solo/bin/solo-uat.sh voice
```

- `init-env` สร้าง `~/.config/dcontact-solo/solo.env` (mode 600) ที่เก็บ secret ทั้งหมด ไม่เขียนทับไฟล์เดิม
- `build` ส่ง working tree ไป build image บน VM app และ VM voice โดยไม่ใช้ registry แล้วตั้ง `SOLO_IMAGE_TAG`
- `data --reset` ลบฐานของ Solo ทั้งหมดแล้วสร้างใหม่ owner อนุมัติให้ล้างข้อมูล UAT นี้ได้
- `app` ตั้ง NFS export ของเสียงบันทึก สร้าง bucket, migrate, rls, `db:seed`, เชื่อมผู้ใช้กับ Keycloak แล้ว seed แบบ Demo ด้วย `scripts/solo-uat-seed.mjs` (seed เปิด `recording_enabled` ของคิว legacy ทุกรอบ ส่วนคิว managed Admin เปิด/ปิดเองใน Console ตั้งแต่ #991)
- `voice` ตั้ง NFS export ซ้ำ (รันซ้ำได้) แล้วเริ่ม nginx, Kamailio และ FreeSWITCH
- `app` ตั้ง NFS ทั้งสองฝั่งก่อน: ติดตั้ง `nfs-kernel-server` บน VM voice และ `nfs-common` บน VM app แล้วเพิ่มบรรทัดใน `/etc/fstab` ของ VM app

เครื่อง app ต่อ npm registry และ Docker Hub (Cloudflare) หลุดเป็นช่วง ๆ (พบ 16 ธันวาคม 2569) build เก็บ package ไว้ใน cache ของ
BuildKit (`dcontact-pnpm-store`, `dcontact-pnpm-meta`) แล้ว ถ้า build ล้มด้วย timeout ให้รัน `build` ซ้ำ

### ความลับต้องไม่อยู่ใน argument ของคำสั่ง

ทุกบัญชีบนเครื่องเห็น argument ของทุก process ด้วย `ps` สคริปต์ของ Solo จึงส่งความลับทางอื่น:

- `docker run`: `export NAME=...` แล้ว `-e NAME` (ไม่ใส่ค่า) หรือ `--env-file`
- `psql`: บรรทัด `\set` จาก `infra/solo/data/psql-set.sh` ผ่าน stdin ไม่ใช้ `-v name=<รหัส>`
- `sed`/`awk`: `sed -f` หรือ `ENVIRON`
- Prisma CLI: รันผ่าน `infra/solo/app/prisma-without-argv-secret.mjs` เพราะ `prisma migrate deploy` ส่ง `DATABASE_URL` เป็น argument ของ schema engine
  (wrapper อยู่ใน image `ops` ต้อง `build` ก่อน `app` ถ้า image เก่ากว่าการแก้นี้)
- `fs_cli`: อ่านรหัส ESL จาก `/etc/freeswitch/.fs_cli_conf` ใน container เช่น `docker exec dcontact-solo-voice-freeswitch-1 sh -c 'HOME=/etc/freeswitch fs_cli -x status'`

`pnpm test:solo-uat-secrets` รัน `solo-uat.sh` ทุกคำสั่งกับตัวบันทึก argument ด้วยค่าทดสอบ (ไม่ต่อเครื่องจริง) CI รันทุก PR
test นี้ไม่รันคำสั่งภายใน container `ops` script ที่เพิ่มในขั้นนั้นต้องไม่ส่งรหัสเป็น argument เช่นกัน
คำสั่งใหม่ที่สคริปต์เรียกต้องเพิ่มในรายการของ test ก่อน ไม่อย่างนั้น test ล้มด้วย `not found`

### หมุนรหัสของ Solo

ทำตอนไม่มีสายและไม่มี session อื่น deploy ช่วงระหว่าง `data` กับ `app` บริการต่อฐานข้อมูลใหม่ไม่ได้ ห้ามใส่ `--reset` (ลบฐานข้อมูล)

1. สำรอง `solo.env` ไว้ในโฟลเดอร์เดิม (mode 600) แล้วสร้างค่าใหม่ด้วย `openssl rand -hex 24` ต่อหนึ่งรหัส แก้ในไฟล์โดยตรง
   - ฐานข้อมูล: รหัสอยู่สองที่ ต้องแก้ให้ตรงกัน
     `SOLO_DB_OWNER_PASSWORD` กับ `DATABASE_URL`, `SOLO_DB_APP_PASSWORD` กับ `APPLICATION_DATABASE_URL`,
     `SOLO_DB_PLATFORM_PASSWORD` กับ `PLATFORM_DATABASE_URL`, `SOLO_DB_PROVISIONER_PASSWORD` กับ `PROVISIONER_DATABASE_URL`
   - ฐานข้อมูลที่อยู่ที่เดียว: `SOLO_KEYCLOAK_DB_PASSWORD`, `SOLO_VOICE_EDGE_OWNER_PASSWORD`, `SOLO_KAMAILIO_DB_PASSWORD`, `SOLO_VOICE_EDGE_PLATFORM_PASSWORD`
   - ผู้ใช้ demo: `SOLO_ADMIN_PASSWORD`, `SOLO_AGENT_PASSWORD` (`app` ตั้งให้ใน Keycloak)
   - FreeSWITCH: `FREESWITCH_ESL_PASSWORD` กับ `FS_ESL_PASSWORD` ต้องเท่ากัน และ `FREESWITCH_DIRECTORY_PASSWORD`
   - Keycloak admin: เปลี่ยนรหัสของ `KEYCLOAK_BOOTSTRAP_ADMIN_USERNAME` ใน Keycloak admin (realm `master`, SSH tunnel พอร์ต 8081) ก่อน
     แล้วใส่ค่าเดียวกันใน `KEYCLOAK_BOOTSTRAP_ADMIN_PASSWORD` เพราะค่าใน env ใช้ตอนสร้างฐานครั้งแรกเท่านั้น
   - softphone จำลอง: `SOLO_SIM_CARRIER_PASSWORD` (8–64 ตัวอักษรหรือตัวเลข) แล้วรัน `sim-carrier` และ `sim-softphones` ซ้ำหลังข้อ 2
2. รันต่อกัน: `solo-uat.sh build` → `data` → `app` → `voice` (`build` ก่อนเสมอ: ถ้า image `ops` ไม่มี wrapper ของ Prisma `app` จะหยุดหลัง `data` เปลี่ยนรหัสไปแล้ว)
3. ตรวจ: login Console และ Workspace ได้, `solo-uat.sh status` ทุกตัว healthy และโทรเข้า `021000001` ได้ แล้วลบไฟล์สำรอง

## ต่ออายุการเข้าสู่ระบบใน Workspace (#1187)

ปิดเป็นค่าเริ่มต้น และยังไม่เคยเปิดบน Solo รอ owner อนุมัติ ก่อนเปิดต้องติดตั้ง D-Phone รุ่นที่มี #1272 ทุกเครื่อง
เพราะรุ่นเดิมตัดสายเมื่อมีคนต่ออายุจาก Workspace บนเครื่องเดียวกัน

1. ตั้ง `SOLO_SESSION_RENEWAL=on` ใน `solo.env` (ค่าว่างคือปิด ค่าอื่นสคริปต์จะไม่ทำงาน)
2. รัน `build` แล้ว `app`
   - `build` ใส่ปุ่มต่ออายุใน Workspace
   - `app` ตั้ง browser flow ของ realm เป็น `dcontact-browser` ที่มีขั้น `dc-reauth-renews-session` แล้วตรวจผลก่อน migration และก่อนเปิดเว็บรุ่นใหม่
     ทำเฉพาะ flow ไม่สร้าง service account และไม่แก้สิทธิ์ใน realm ถ้า realm ใช้ flow อื่นที่ไม่รู้จักจะหยุดและไม่เขียนทับ
3. ตรวจอายุ session ของ realm: ระยะไม่ใช้งาน (SSO Session Idle) ต้องเกิน 20 นาที (สคริปต์ไม่ได้ตรวจให้) ไม่อย่างนั้นแถบเตือนจะขึ้นตลอด

ค่าจริงของ realm บน Solo ที่อ่านเมื่อ 16 ธันวาคม 2569 ตรงตามเงื่อนไข: flow `browser` เดิม, session idle 30 นาที, อายุสูงสุด 10 ชั่วโมง,
refresh token ใช้ได้ครั้งเดียว, ไม่มี password policy, ไม่บังคับยืนยันอีเมล และไม่มีองค์กรใดเปิด "บังคับ 2FA"

ผลข้างเคียง:

- `dcontact-browser` บังคับ 2FA กับผู้ใช้ขององค์กรที่เปิด "บังคับ 2FA" ไว้ ซึ่ง flow เดิมของ Keycloak ไม่บังคับ และสคริปต์เปิด required action
  `CONFIGURE_TOTP` ให้ถ้าปิดอยู่
- การใส่รหัสผ่านซ้ำบน session เดิมจากแอปใดก็ตาม ไม่ใช่เฉพาะปุ่มใน Workspace จะเริ่มนับอายุใหม่ และ refresh token เดิมของทุกแอปบน
  session นั้นใช้ไม่ได้ แอปเหล่านั้นต้องขอ token ใหม่จาก cookie

ปิดกลับ: ลบค่าแล้ว `build` และ `app` ใหม่ ปุ่มจะหายไป ส่วนขั้นใน Keycloak และผลข้างเคียงข้างบนยังอยู่ ถ้าต้องการถอดให้ตั้ง `dc-reauth-renews-session`
เป็น DISABLED หรือผูก realm กลับไปที่ flow `browser` ใน Keycloak admin

## ข้อมูลทดสอบ

owner อนุมัติเมื่อ 19 พฤศจิกายน 2569 ให้ seed แบบ Demo ทีมขาย: tenant `demo`, ทีม Customer Care, identity binding, สิทธิ์ WORK/VIEW บน `system:all-customers` และ CONTACT_CREATE ของ Admin ลงฐานโดยตรง ไม่ผ่าน Platform provisioning จึงไม่ใช่หลักฐานของ flow สร้าง tenant หรือ identity

| ผู้ใช้ | รหัสผ่าน |
| --- | --- |
| `admin@demo.local` | `SOLO_ADMIN_PASSWORD` ใน `solo.env` |
| `agent1000@demo.local`, `agent1001@demo.local` | `SOLO_AGENT_PASSWORD` ใน `solo.env` |
| `supervisor@demo.local` (Supervisor ทีม Customer Care) | `SOLO_AGENT_PASSWORD` ใน `solo.env` |

เปิดด้วย `?tenant=demo` ทุกครั้ง: Console และ Workspace เดา tenant จาก subdomain แรกของ hostname ถ้าไม่ระบุ ซึ่งบน Solo จะได้ `dcontact-solo-uat` / `dcontact-solo-workspace-uat` และ Keycloak ตอบ `invalid_scope`

| แอป | URL |
| --- | --- |
| Console | `https://dcontact-solo-uat.osd.co.th/?tenant=demo` |
| Workspace | `https://dcontact-solo-workspace-uat.osd.co.th/?tenant=demo` |

trunk จำลอง `lan-sim` รับสายจาก `SOLO_SIM_TRUNK_IP` เท่านั้น เบอร์ `021000001` เข้าคิวตรง (2000), `021000002` เข้า IVR (2001) และ `021000004` เข้าเบอร์ 2002 ซึ่ง operator จองให้คิว managed ที่ Admin สร้างใน Console ([new-tenant-onboarding.md](new-tenant-onboarding.md), managed routing เปิดด้วย `TELEPHONY_MANAGED_VOICE_ENABLED=true` ใน `solo.env`) โทรเข้าด้วย SIPp หรือ softphone จากเครื่องนั้นไปที่ `sip:021000001@192.168.31.206:5060`

### เบอร์ลูกค้าทดสอบ (โทรกลับและ Outbound Preview)

เบอร์ลูกค้าของสายโทรกลับ (#1061) และ Outbound Preview (#1086) เป็นเบอร์ภายใน `1xxx` (เบอร์ภายนอกดูหัวข้อ #1126 ถัดไป) แต่บน Solo ไม่มีเครื่องอื่นนอกจาก D-Phone ของ Agent ที่รับเบอร์ `1xxx` ได้
(directory ของ FreeSWITCH ให้เฉพาะ Agent ที่มี work-session lease และ D-Phone รับเฉพาะสายของงานที่มอบให้ Agent คนนั้น)
จึงมีเบอร์ลูกค้าทดสอบที่ FreeSWITCH รับเอง กำหนดใน `solo.env`:

```bash
SIP_TEST_CUSTOMERS=1990:answer,1991:noanswer,1992:busy
```

| เบอร์ | พฤติกรรม | ใช้ทดสอบ |
| --- | --- | --- |
| `1990` | ดัง 3 วินาที รับสาย ส่งเสียงบี๊บ 1 kHz สองครั้ง แล้วส่งเสียงของ Agent กลับ (echo) วางเองหลัง 10 นาที | ลูกค้ารับสาย, เสียงสองทาง, Agent วางสาย |
| `1991` | ดังไปเรื่อย ๆ ไม่รับ | ลูกค้าไม่รับ (หมด `call_timeout` 30 วินาที) |
| `1992` | สายไม่ว่างทันที | ลูกค้าสายไม่ว่าง |

- ใส่เบอร์นี้เป็นเบอร์ของลูกค้า (Customer 360) แล้วนัดโทรกลับหรือใส่ในรายชื่อ Outbound Preview ตามปกติ
- API ตอบ directory ของเบอร์นี้เฉพาะตอน FreeSWITCH หาปลายทางของสาย (`action=user_call`) เป็น `loopback` เข้า context `dcontact-test-customer`
  ([test-customer.xml](../infra/freeswitch/conf/dialplan/test-customer.xml)) ไม่มีใคร register เป็นเบอร์นี้ได้ ถ้าผู้ใช้คนใดของ tenant ถือเบอร์เดียวกัน (sign in หรือไม่ก็ตาม) เบอร์นั้นไม่ใช่เบอร์ทดสอบของ tenant นั้น
- API ไม่ยอมเริ่มถ้าตั้งค่านี้กับ `NODE_ENV=production`
- ทุก tenant บน Solo ใช้เบอร์ชุดเดียวกัน เบอร์เหล่านี้ไม่มีข้อมูลลูกค้าและไม่ต่อออกนอก FreeSWITCH
- `solo.env` ที่สร้างก่อน #1061/#1086 ต้องเพิ่มบรรทัดนี้เอง แล้วรัน `app` (API) และ `voice` (FreeSWITCH โหลด `mod_loopback` และ dialplan ใหม่)
- ระหว่างรอลูกค้ารับ Agent ได้ยินเสียง ringback (US 440+480 Hz) แทนความเงียบ ทั้งเบอร์ทดสอบและเบอร์ `1xxx` อื่น

### trunk provider จำลองและเบอร์ลูกค้าภายนอก (#1126)

Asterisk บน VM data (`192.168.31.208`) เป็น "ผู้ให้บริการ" จำลอง ติดตั้งด้วย `bash infra/solo/bin/solo-uat.sh sim-carrier`
(config ใน [infra/solo/sim-carrier](../infra/solo/sim-carrier/)) Kamailio เชื่อ Asterisk จาก IP เหมือน trunk จริง (trunk `sim-carrier`) ไม่มีการ register ระหว่างกัน

| เบอร์ | ความหมาย |
| --- | --- |
| `021000011` | DID ของ tenant `demo` → เบอร์ 2002 (คิว managed) และเป็นเบอร์ที่โชว์ตอน tenant `demo` โทรออก |
| `021000012` | DID ของ tenant `demo` → คิวตรง 2000 |
| `0810000001`–`0810000005` | ลูกค้า: softphone register กับ Asterisk ด้วยเบอร์นี้เป็น username (DID = extension) |

- softphone ลูกค้า: server `192.168.31.208:5060` UDP, username/auth = เบอร์ลูกค้า, รหัส `SOLO_SIM_CARRIER_PASSWORD` ใน `solo.env` (ต่อ VPN หรือ Wi-Fi office)
- ลูกค้าโทรเข้า: กด `021000011` หรือ `021000012` จาก softphone; caller ID เป็นเบอร์ลูกค้า Customer 360 จึงหาลูกค้าเจอ
- D-Contact โทรออก (Callback, Outbound Preview): เบอร์ที่เป็น softphone ที่ register อยู่ดังที่เครื่องนั้นและรับเอง (`Call-Info: answer-after=0`);
  เบอร์อื่นเข้าคิว `customers` ที่ดังทุกเครื่องและรับเอง ถ้าไม่มีเครื่อง register เลย Asterisk รับเองแล้วส่งเสียงกลับ (echo)
- `+66…` ถูกแปลงเป็น `0…` ก่อนหาเครื่อง

ให้ Callback และ Outbound Preview โทรเบอร์ภายนอกได้ ต้องมีสองชั้น:

1. deployment: ใน `solo.env` แล้วรัน `app`

   ```bash
   VOICE_EXTERNAL_DIALING=on
   TELEPHONY_EXTERNAL_DIAL_TEMPLATE=sofia/pstn-sim/{number}@192.168.31.206:5060
   ```

2. tenant (#1129): platform operator เปิดใน Platform Console → รายการ tenant → **โทรออกเบอร์นอก** ของ tenant นั้น
   ใส่เบอร์ที่โชว์ (ของ tenant `demo` คือ `021000011`), ประเทศที่โทรได้ (ค่าเริ่มต้น `66`) และเหตุผล ทุกครั้งที่บันทึกเกิด revision ใหม่และเก็บประวัติ

- `VOICE_EXTERNAL_DIALING` (API) เป็นสวิตช์ของทั้ง deployment; tenant ที่ operator ยังไม่เปิด (หรือไม่มีเบอร์โชว์) เห็นใน Workspace ว่า
  "องค์กรยังไม่เปิดให้โทรเบอร์ภายนอก" และ D-Phone ของ Agent ไม่ดัง
- เบอร์ `0…` นับเป็นประเทศ 66; `+E.164` ต้องอยู่ในประเทศที่ tenant อนุญาต และเบอร์ดาวเทียม/เครือข่ายระหว่างประเทศ/ค่าบริการสูง
  (`+800`, `+808`, `+870`, `+878`, `+881`–`+883`, `+888`, `+979`, `+991`) ถูกกันเสมอ ทั้งใน Dialer และ Telephony
- Contact Governance (DNC, consent, เวลาโทร) ยังถูกถามทุกสาย
- Telephony ส่งขาลูกค้าผ่าน profile `pstn-sim` ไป Kamailio พร้อม `X-DContact-Domain` และเบอร์โชว์ของ tenant (อ่านจากตาราง cache 30 วินาที);
  Kamailio ตรวจว่าเบอร์โชว์เป็นของ tenant และเลือก trunk ที่เบอร์นั้นผูกไว้ (`sim-carrier` → Asterisk) เบอร์ที่ไม่ได้อยู่ในตาราง `number` ของ voice edge จึงโทรออกไม่ได้
- `TELEPHONY_EXTERNAL_CALLER_IDS` (#1126) เลิกใช้แล้วตั้งแต่ #1129 ลบออกจาก `solo.env` ได้
- ทดลองเส้นทางเสียงโดยไม่ผ่านแอป (บน VM voice):
  `HOME=/etc/freeswitch fs_cli -x "originate {sip_h_X-DContact-Domain=dcontact.local,origination_caller_id_number=021000011}sofia/pstn-sim/0810000001@192.168.31.206:5060 &echo"`

#### softphone ลูกค้าที่รับสายเอง (baresip)

ติดตั้งด้วย `bash infra/solo/bin/solo-uat.sh sim-softphones` (หลัง `sim-carrier`; config ใน [infra/solo/sim-carrier/baresip](../infra/solo/sim-carrier/baresip/))
ได้ baresip สองตัวบน VM data ที่ register เบอร์ `0810000004` และ `0810000005` ไว้ตลอด (systemd `baresip-sim@<เบอร์>`) ใช้ทดสอบโดยไม่ต้องมีคนถือเครื่อง
เบอร์ `0810000001`–`0810000003` เว้นไว้ให้คนใช้ softphone จริง (เช่น Linphone หรือ Zoiper)

- รับทุกสายทันที ส่งเสียง tone 440 Hz และเขียนเสียงที่ได้ยินลง `/var/lib/baresip-sim/<เบอร์>/last-call.wav` (ทับทุกสาย)
- ช่องสั่งงาน `ctrl_tcp` (JSON แบบ netstring) ที่ `127.0.0.1:4504` และ `127.0.0.1:4505` บน VM data เช่น `reginfo`, `dial 021000011`, `hangup`
- ทดลองสายจริงจาก Workspace: `bash scripts/solo-call-trial.sh` ใช้ `agent1000` กับเบอร์ `0810000004` ทำสายเข้า ผูกลูกค้า Outbound Preview และโทรกลับ
  (ราว 3 นาที เลือกบางขั้นได้ เช่น `inbound,link`) สคริปต์แย่งที่นั่งของ `agent1000` และเพิ่มสาย แคมเปญ และนัดใน tenant demo จึงตรวจก่อนว่าไม่มีใครทดสอบอยู่
- ตรวจเสียงสองทางโดยไม่ผ่านแอป: originate ไปเบอร์นี้ด้วย `&echo` แล้ววัดว่า `last-call.wav` ไม่เงียบ (tone ที่สะท้อนกลับ)

## ข้อจำกัด

- VM เล็กกว่าสเปก Solo ราวครึ่ง ใช้ทดสอบหลายสายพร้อมกันได้ ไม่ได้ load test
- เสียงบันทึกพึ่ง NFS จาก VM voice:
  - NFS ตอบ error ทันที (เช่น สิทธิ์ไม่พอ): สายยังรับได้แต่ไม่มีเสียงบันทึก
  - NFS ไม่ตอบ (VM voice ล่ม หรือ nfsd เพิ่ง restart และอยู่ใน grace period 90 วินาที): `call.answered` ไม่รอ storage แล้ว
    จึงไม่เกิน offer timeout ส่วน `call.hangup` รอไม่เกิน 3 วินาที ถ้าเตรียมโฟลเดอร์ไม่ทัน 5 วินาที สายนั้นไม่มีเสียงบันทึก
    ไฟล์ที่ archive ไม่ทันจะถูก retry ต่อ ([voice-recording-supervisor-playback.md](voice-recording-supervisor-playback.md#การ-archive-ของ-telephony))
  - mount หายทั้งก้อน (ทุกไฟล์ได้ `ENOENT`): Telephony ไม่หยุดลองรายการใด จนกว่าจะมีไฟล์อื่นของ node archive สำเร็จ
    แก้ mount แล้วรายการค้างจะขึ้นเองในรอบ retry
  - กู้คืน: ตรวจด้วย `sudo ls /mnt/dcontact-solo/recordings` บน VM app แล้วรัน `solo-uat.sh voice` ถ้ายังไม่หาย ปิด `recording_enabled` ของคิวใน Console (seed จะเปิดคืนตอนรัน `app` รอบถัดไป)
- ใครก็ตามที่ส่ง NFS จาก IP ของ VM app ได้ (รวม container อื่นบน VM นั้น) อ่านและแก้ไฟล์ WAV ก่อน archive ได้ ข้อมูลวิ่งบน LAN แบบไม่เข้ารหัส รับได้สำหรับ UAT ที่ใช้ข้อมูล demo ไม่ใช่แบบสำหรับ production
- ไฟล์ WAV บน VM voice ไม่ถูกลบหลังส่งเข้า object storage (ยังไม่มี retention) และไม่มีการสำรองข้อมูลนอกเครื่อง
- realm ใช้ client ของ dev (`agent-desktop`, `dcontact-dev-readiness`) ที่รองรับ password grant ใช้ใน LAN เท่านั้น
- ยังไม่เปิด ufw บนเครื่อง การจำกัดอยู่ที่ ACL ของ FreeSWITCH, `pg_hba` และ Caddy
- เครื่องที่ทดสอบต้องส่ง UDP ถึง 192.168.31.206 ได้ ถ้าอยู่คนละ subnet ต้องให้ router เปิด 5060 และ 16384–16683

## QM worker

service `qm` ใน `infra/solo/app/docker-compose.yml` รัน `apps/qm` (`/app/qm/dist/main.js` ใน image `services`)
รับ `interaction.ended` จาก `dc.interaction.events` สร้าง transcription job, consume `dc.qm.jobs` และรัน `QmRetryDispatcher` ทุก 5 วินาที

- อยู่หลัง compose profile `qm` ขั้น `app` จึงไม่เริ่ม QM จนกว่า `solo.env` มี `COMPOSE_PROFILES=qm`
- ต่อฐานด้วย `APPLICATION_DATABASE_URL` (`dcontact_app`, NOBYPASSRLS) ไม่ใช่ owner แบบ API
- แก้ `solo.env` ที่เครื่อง operator (`~/.config/dcontact-solo/solo.env`) เสมอ เพราะ `solo-uat.sh app` คัดลอกไฟล์นี้ทับไฟล์บน VM ทุกรอบ
- QM เรียก ASR ตาม [D-Contact ASR Provider Protocol v1](qm-asr-provider-protocol.md) ระหว่างที่ยังไม่มีโมเดลจริงใช้ service `qm-asr-simulator`
  ซึ่งอยู่หลัง profile `qm` เดียวกัน ดาวน์โหลดไฟล์เสียงจริงแต่คืนข้อความจำลองขึ้นต้น `[จำลอง]` (ห้ามใช้เป็นหลักฐานประเมินจริง)
- เส้นทาง (ทุกขาเป็น HTTPS ด้วย cert `*.osd.co.th` จบที่ nginx บน VM voice แล้วส่งต่อให้ web บน VM app)
  - QM → `https://SOLO_ASR_HOST/v1/transcriptions` → web → `qm-asr-simulator:8090`
  - simulator → `https://SOLO_MEDIA_HOST/recordings/...?X-Amz-Signature=...` → web → `object-storage:9000` โดยคง `Host` เดิม เพราะ signature ผูกกับ host
  - nginx รับสอง host นี้เฉพาะจาก IP ของ VM app และ access log ของสอง host นี้ไม่บันทึก path/query (signed URL มี access key และ signature) ส่วน web รับ media เฉพาะ `GET`/`HEAD` ใต้ `/recordings/` ที่มี `X-Amz-Signature` และ ASR เฉพาะ `/v1/transcriptions`, `/v1/health`
  - signed URL ลงนามด้วย `S3_ACCESS_KEY` ซึ่งเป็น root credential ของ RustFS ถ้าเปลี่ยนไปใช้ provider ภายนอกต้องเพิ่ม IP ของ provider ใน nginx และทบทวนการเปิด host media
- ค่าใน `solo.env` ของ operator ก่อนเปิด (`init-env` ของ `solo.env` ใหม่ใส่ให้แล้ว ยกเว้น `COMPOSE_PROFILES`; `solo.env` เดิมต้องแก้เอง)

  ```bash
  SOLO_MEDIA_HOST=dcontact-solo-media-uat.osd.co.th
  SOLO_ASR_HOST=dcontact-solo-asr-uat.osd.co.th
  QM_MEDIA_ENDPOINT=https://dcontact-solo-media-uat.osd.co.th
  QM_TRANSCRIPTION_PROVIDER_ID=dcontact-asr-simulator
  QM_TRANSCRIPTION_ENDPOINT=https://dcontact-solo-asr-uat.osd.co.th/v1/transcriptions
  QM_TRANSCRIPTION_API_KEY=<ค่าสุ่มใหม่ เช่น openssl rand -hex 24>
  QM_SCORING_ENDPOINT=
  COMPOSE_PROFILES=qm
  QM_TRANSCRIPTION=on
  ```

  - `QM_TRANSCRIPTION=on` (API) ให้ Admin เปิดถอดเสียงของคิว managed ได้ (AM2.4, #1259) ถ้าปิด QM worker ให้ตั้งกลับเป็น `off`

  - simulator ใช้ `QM_TRANSCRIPTION_API_KEY` เป็น token ที่รับ จึงไม่ต้องมี secret เพิ่ม ถ้าค่าว่าง simulator ไม่ยอมเริ่ม
  - `QM_SCORING_ENDPOINT=` ค่าว่าง = ถอดเสียงอย่างเดียว ไม่สร้าง auto-QM draft ถ้าคง placeholder ไว้ คิวที่เปิด `autoQmEnabled` จะถอดเสียงสำเร็จแต่ไม่มี draft เหลือแค่ error log
  - เมื่อมีโมเดลจริงเปลี่ยน `QM_TRANSCRIPTION_PROVIDER_ID`, `QM_TRANSCRIPTION_ENDPOINT` และ key ไปที่ gateway ของโมเดลนั้น (ต้องผ่าน contract test ก่อน) แล้วลบ `qm-asr-simulator` ออก
- ถ้าเปิดด้วยค่า placeholder (`*.example.internal`) job จะล้มครบ `transcriptionMaxAttempts` แล้วเป็น `FAILED` ทั้ง job อัตโนมัติและ job ที่ Supervisor สั่งเอง
  รวมถึง job ที่ API publish ไว้ก่อนมี worker ซึ่ง dispatcher กวาดขึ้นมาหลังค้างเกิน 5 นาที
- เปิด: แก้ `solo.env` ของ operator ตามด้านบน รัน `solo-uat.sh build` (image ต้องมี simulator) แล้ว `solo-uat.sh app` และ `solo-uat.sh voice` (ขั้น `voice` สร้าง container nginx ใหม่ทุกครั้งเพื่อให้โหลด `nginx.conf` ใหม่ Console/Workspace จะสะดุดไม่กี่วินาที)
  ตรวจว่า compose บน VM เห็น service ด้วย `docker compose --env-file solo.env config --services | grep qm` ใน `/opt/dcontact-solo/app`
  แล้วดู log ด้วย `docker compose --env-file solo.env logs -f qm qm-asr-simulator`
  simulator log หนึ่งบรรทัดต่อคำขอ (`asr-simulator request` พร้อม status, ความยาวเสียง และจำนวน segment) ไม่ log URL ของไฟล์เสียง
- ปิด: ลบ `COMPOSE_PROFILES=qm` ออกจาก `solo.env` ของ operator และของ VM แล้วรัน `docker compose --env-file solo.env --profile qm rm -sf qm qm-asr-simulator` บน VM
  ถ้าลบค่าแต่ไม่ลบ container `up -d` รอบถัดไปจะไม่ recreate service ของ profile `qm` และ container เดิมรันต่อด้วย image เก่า
- ข้อจำกัดที่ควรรู้ตอนทดสอบ
  - consumer เริ่มอ่านที่ offset ล่าสุดทุกครั้งที่ process เริ่ม `interaction.ended` ที่เกิดระหว่าง QM ดับ (รวมช่วง deploy) จึงไม่ได้ job
  - คิว managed ยังไม่ publish `interaction.ended` ขึ้น Kafka ทางอัตโนมัติจึงใช้ได้เฉพาะคิว legacy 2000/2001 คิว managed ที่เปิดบันทึกเสียงใช้ manual request (`POST qm/interactions/:id/transcription-jobs`) แทน
  - SIPp เล่นเสียงฝั่งลูกค้าอย่างเดียว ถ้า Agent ไม่พูด simulator จะเห็นเสียงแค่ channel ซ้าย (`CONTACT`)

## แชตภายในและไฟล์แนบ (#1111)

แชตภายในใช้ได้เมื่อ tenant มี entitlement `module_collab: true` (รายละเอียดใน [docs/internal-chat.md](internal-chat.md)) ไฟล์แนบบน Solo ใช้ส่วนนี้

- bucket `collab` ใน RustFS เดิม (สร้างตอนขั้น `app` ด้วย `object-storage-init.mjs`)
- service `clamav` อยู่หลัง compose profile `chat-files` ใช้ RAM ราว 1.5 GB ตอนโหลดฐานสแกน และดาวน์โหลดฐานผ่าน freshclam จากอินเทอร์เน็ตของ VM app ครั้งแรกใช้หลายนาที ระหว่างนั้นไฟล์ยังเป็น "กำลังตรวจความปลอดภัย" และลองใหม่เอง
- ดาวน์โหลดผ่าน API บน host Workspace ด้วย token ของผู้ใช้ (`CHAT_MEDIA_ORIGIN=https://SOLO_WORKSPACE_HOST`) ไม่มี host แยก เพราะ browser ดึงไฟล์ด้วย `fetch` พร้อม token อยู่แล้ว
- nginx บน VM voice รับ body ได้ 21 MB เฉพาะ `/api/v1/internal-chat/attachments/` path อื่นคง 5 MB
- ค่าใน `solo.env` ของ operator (`init-env` ใส่ให้แล้ว ยกเว้น `COMPOSE_PROFILES`; `solo.env` เดิมต้องเพิ่มเอง)

  ```bash
  S3_BUCKET_COLLAB=collab
  CHAT_CLAMD_HOST=clamav
  CHAT_MEDIA_ORIGIN=https://dcontact-solo-workspace-uat.osd.co.th
  CHAT_MEDIA_SIGNING_KEY=<ค่าสุ่มใหม่ เช่น openssl rand -hex 32>
  COMPOSE_PROFILES=<profile เดิม>,chat-files
  ```

- เปิด: เพิ่มค่าด้านบน รัน `solo-uat.sh build`, `solo-uat.sh app` และ `solo-uat.sh voice` (โหลด `nginx.conf` ใหม่) แล้วเปิด `module_collab` ให้ tenant ที่ทดสอบ
- tenant ที่ seed บน Solo ไม่ได้ผ่าน provisioning จึงไม่มี `tenant_plan_bindings` และทุกโมดูลที่ตรวจ entitlement อ่านเป็นปิด เปิดแชตให้ tenant หนึ่งด้วยสคริปต์สำหรับ UAT (ไม่แทน binding ที่มีอยู่แล้ว) ในขั้น ops ของ `solo-uat.sh` หรือ container `ops`:

  ```bash
  DCONTACT_UAT=solo node packages/db/prisma/uat-internal-chat-entitlement.mjs <tenant-id>
  ```
- ปิดไฟล์แนบอย่างเดียว: ลบ `CHAT_*`/`S3_BUCKET_COLLAB` ออกจาก `solo.env` (ข้อความยังส่งได้) ปิด ClamAV: เอา `chat-files` ออกจาก `COMPOSE_PROFILES` แล้ว `docker compose --env-file solo.env --profile chat-files rm -sf clamav` บน VM

## Tenant People และคิว managed (#977, #979)

ทดลองบน Solo วันที่ 22 พ.ย. 2569 (owner อนุมัติ) ด้วย release `bc459bc` และ config ของ voice จาก PR #982

- `solo.env` เปิด `TELEPHONY_MANAGED_VOICE_ENABLED=true` และค่า `TENANT_PEOPLE_*` ที่ได้จาก `scripts/tenant-voice-onboarding.mjs`
  (รันผ่าน SSH tunnel ไป `.208:5432` และ Keycloak `127.0.0.1:8081` บน `.207`, `--node fs-solo`,
  `--issuer https://<console host>/auth/realms/dcontact --backchannel-url http://keycloak:8080/auth/realms/dcontact`)
  ใส่ค่าใน `solo.env` โดยไม่ครอบ quote เพราะ `env_file` ของ docker ไม่ตัด quote ออก
- เบอร์ 2002 ของ tenant `demo` จองไว้ให้คิว managed ขั้น `data` ใส่ `021000004` → 2002 บน trunk `lan-sim` (`SOLO_SIM_TRUNK_IP`)
  บน Solo ตอนนี้แถวนี้ถูกใส่มือบน trunk `lan-sim-app` (โทรจาก VM app แบบเดียวกับ `021000003`) และ `ON CONFLICT DO NOTHING` จะคงแถวเดิมไว้
- realm ที่ import ไปก่อน #977 ไม่มี SMTP ส่วน `render-realm.mjs` ใส่ Mailpit ให้เฉพาะตอน import ครั้งแรก
  realm เดิมต้องให้ operator ตั้ง SMTP (host `mailpit`, port `1025`) ผ่าน Admin API ก่อนเชิญผู้ใช้ผ่าน Console


## Web Chat (#1044)

เปิดด้วย `WEBCHAT=on` ใน `solo.env` แล้วรัน `build` และ `app` (migration `20261127170000_webchat_round_one` ถูก apply ในขั้น `app`) รายละเอียดการทำงานอยู่ใน [webchat.md](webchat.md)

- Admin ของ tenant ตั้งค่าที่ Console **การเชื่อมต่อ → ช่องทางลูกค้า → Web Chat**: เลือกคิว เพิ่มโดเมน และเปิดใช้งาน แล้วกด "เปิดหน้าทดลอง" เพื่อคุยในฐานะลูกค้าได้โดยไม่ต้องมีเว็บ
- widget, หน้าต่างแชท และหน้าทดลองอยู่ใต้ `https://<console host>/api/v1/webchat/` จึงไม่ต้องแก้ nginx หรือ Caddy
- เว็บจริงที่จะฝังต้องเข้าถึง console host ได้ ผู้ทดสอบที่ map host ในเครื่องตัวเองต้องเปิดเว็บนั้นจากเครื่องเดียวกัน
- ชุดทดลองทั้งเส้น `apps/workspace/e2e-real/webchat-trial.spec.ts` รันกับ Solo ได้โดยตั้ง `WEBCHAT_TRIAL_WORKSPACE`, `WEBCHAT_TRIAL_CONSOLE`, `WEBCHAT_TRIAL_ADMIN_PASSWORD`, `WEBCHAT_TRIAL_AGENT_PASSWORD` (อ่านจาก `solo.env` ห้ามพิมพ์ออกจอ) และ `WEBCHAT_TRIAL_HOST_RULES="MAP dcontact-solo-uat.osd.co.th 192.168.31.206, MAP dcontact-solo-workspace-uat.osd.co.th 192.168.31.206"` แล้วรัน `pnpm exec playwright test -c playwright.webchat-trial.config.ts` ใน `apps/workspace` ชุดนี้เปิดหน้า ช่องทางลูกค้า (`view=customer-channels`) แล้วเปิด Web Chat widget แรกของ tenant (หรือเพิ่มใหม่ถ้ายังไม่มี) และเพิ่ม `http://127.0.0.1:8899` ในโดเมนที่อนุญาตของ tenant demo
- ปิดได้ด้วย `WEBCHAT=off` แล้วรัน `app` ให้ Agent ปิดและบันทึกผลแชทที่ค้างก่อน มิฉะนั้น Agent ที่ถือห้องจะติดสถานะของแชทและไม่ได้รับสายจนเปิดกลับ ([webchat.md](webchat.md#ข้อจำกัดของรอบแรก))

### Web Chat และเว็บ demo จากอินเทอร์เน็ตผ่าน Cloudflare Tunnel

ใช้ tunnel ตัวเดียวกับ LINE จริง ([LINE จริงผ่าน Cloudflare Tunnel](#line-จริงผ่าน-cloudflare-tunnel)) ต้องเปิด profile `line-tunnel` อยู่แล้ว เพิ่ม Published application ใน tunnel อีกสองชื่อ:

| hostname ตัวอย่าง | service | สิ่งที่เปิด |
| --- | --- | --- |
| `chat.secodev.app` | `HTTP` → `web:8091` | เฉพาะ path ที่ widget เรียก: `widget.js`, `frame.js`, `frame.css`, `demo.js`, `frame`, `demo` (GET) และ `public/<tenant>/<widget>/embed\|bootstrap\|icon\|sessions`, `public/<tenant>/sessions/<session>[/messages\|/end]` (GET/POST, body ไม่เกิน 64KB) |
| `demo.secodev.app` | `HTTP` → `web:8092` | หน้าเว็บของบริษัทสมมุติ (`infra/solo/app/demo-site/index.html`) ที่ฝัง widget จาก `chat.secodev.app` ไม่มี API ข้างหลัง |

API ของ Admin (`/api/v1/webchat/widget`), ของ Agent, path อื่น และ path ดิบที่มี `%`, `/.`, `//` หรือ `\` ตอบ 404 จาก Caddy ส่วน `X-Forwarded-For` ตั้งจาก `Cf-Connecting-Ip` ให้ rate limit ของ widget นับตาม IP ผู้เยี่ยมชมจริง

1. ใน tunnel → Routes → Add route → Published application เพิ่มสองชื่อตามตาราง เว้น path ว่าง
2. ใน `solo.env` ตั้ง `SOLO_DEMO_CHAT_ORIGIN=https://chat.secodev.app`, `SOLO_DEMO_WEBCHAT_TENANT=<tenant id>` และ `SOLO_DEMO_WEBCHAT_WIDGET=<widget id>` (ดูได้จากโค้ดฝังในหน้าตั้งค่า Web Chat ของ Console) ขั้น `app` ตรวจรูปแบบค่าเหล่านี้ก่อน เพราะ Caddy เขียนลง HTML ถ้าว่าง หน้า demo ไม่วาด widget
3. Admin ของ tenant เพิ่ม `https://demo.secodev.app` ในโดเมนที่อนุญาตของ widget (Console **การเชื่อมต่อ → ช่องทางลูกค้า → Web Chat**) ไม่เช่นนั้นตัวโหลดไม่วาดปุ่ม และหน้าต่างแชทถูก `frame-ancestors` บล็อก
4. รัน `app` แล้วเปิด `https://demo.secodev.app/` จากเครื่องใดก็ได้ ปุ่มแชทอยู่มุมขวาล่าง หน้าทดลองในตัว `https://chat.secodev.app/api/v1/webchat/demo?tenant=<tenant id>&widget=<widget id>` ก็ใช้ได้โดยไม่ต้องเพิ่มโดเมน

- ใน zone `secodev.app` ให้ปิด Rocket Loader และ Email Obfuscation ของ `demo.` และไม่ตั้ง challenge (Bot Fight Mode, กฎ WAF แบบ challenge) กับ `chat.` เพราะ CSP ของหน้า demo บล็อก script ที่ Cloudflare แทรก และตัวโหลดเรียก `embed` ข้าม origin จึงอ่านหน้า challenge ไม่ได้ ปุ่มแชทจะไม่ขึ้นโดยไม่มีข้อความ
- rate limit ของ API นับตาม IP ทั้งค่า ผู้ที่หมุน IPv6 ใน /64 เดียวกันข้ามได้ ถ้าเปิด demo นาน ให้ตั้ง rate limiting rule ของ Cloudflare บน `chat.` เพิ่ม
- `Access-Control-Allow-Origin` ของคำตอบส่วนใหญ่ยังเป็น workspace host (ค่า CORS ของ API ทั้งตัว) จึงเห็นชื่อ host ภายในได้ ไม่กระทบการทำงานของ widget
- เว็บจริงของลูกค้าฝังด้วย `<script src="https://chat.secodev.app/api/v1/webchat/widget.js" ...>` และเพิ่ม origin ของเว็บนั้นในโดเมนที่อนุญาต
- ปิดเฉพาะ Web Chat ภายนอก: ลบสอง route ใน Cloudflare (LINE ยังทำงาน) ปิดทั้งหมด: เอา `line-tunnel` ออกจาก `COMPOSE_PROFILES`

## บอตและปลายทางของ Flow (#1331)

ขั้นบอตและขั้นเรียกระบบภายนอกในผังแชตต้องเปิด `FLOWS=on` และตั้งค่าใน `solo.env`:

- `FLOW_CONNECTIONS_ALLOW_PRIVATE=on` ให้ปลายทางเป็น `http` หรือที่อยู่ภายในได้ (เฉพาะ dev และ Solo)
- `FLOW_CALLBACK_BASE_URL=http://api:3000` ให้บอตที่ตอบ `202` ส่งคำตอบภายหลังได้
  ค่านี้ใช้ได้กับบอตใน network ของ app VM เท่านั้น บอตจากอินเทอร์เน็ตต้องมี path `/api/v1/flow-callbacks/*` บน gateway สาธารณะ ซึ่งยังไม่เปิด

บอตตัวอย่าง (`scripts/sample-participant-bot.mjs`, profile `sample-bot`) เป็นทั้งบอตภายนอกและระบบคำสั่งซื้อ:

1. Console → ผังอัตโนมัติ → บอตและปลายทาง → เพิ่มปลายทาง ที่อยู่ `http://sample-bot:8895` แล้วคัดลอกรหัสลับที่แสดงครั้งเดียว
2. ใส่รหัสลับใน `SAMPLE_BOT_SECRET` ของ `solo.env` เพิ่ม `sample-bot` ใน `COMPOSE_PROFILES` แล้วรัน `app`
3. เพิ่มบอตชนิดภายนอกที่ใช้ปลายทางนี้ แล้วใช้ในขั้นบอตของผัง ขั้นเรียกระบบภายนอกใช้ path `/orders/{{vars.orderId}}`
4. ลูกค้าพิมพ์เลขคำสั่งซื้อ (บอตตอบสถานะ), `ช้า` (ตอบ `202` แล้วส่งคำตอบภายหลัง), `เงียบ` (ไม่ตอบ),
   `เจ้าหน้าที่` (ส่งต่อพร้อมสรุป) หรือ `จบ` (จบที่บอต) ส่วนเลขที่เป็นศูนย์ทั้งหมด เช่น `/orders/000` ตอบ `404`

หมุนรหัสลับในหน้า Console แล้วต้องใส่รหัสใหม่ใน `solo.env` และรัน `app` อีกครั้ง

## Journey (#1067)

service `journey` และ `cases` ใน `infra/solo/app/docker-compose.yml` อยู่หลัง compose profile `journey` (image `services` เดียวกับ API) รายละเอียดการทำงานอยู่ใน [journey-round-one.md](journey-round-one.md)

1. ใน `solo.env` ตั้ง `INTERACTION_OUTCOME_EVENTS=on`, `J5_CANVAS_WRITE_ENABLED=true`, `J5_PUBLISH_UI_ENABLED=true` และเพิ่ม `journey` ใน `COMPOSE_PROFILES` (คั่นด้วย comma กับ profile ที่มีอยู่) แล้วรัน `build` และ `app` (migration `20261130090000_interaction_outcome_outbox` ถูก apply ในขั้น `app`)
2. ข้อมูลที่ยังไม่มีหน้าจัดการต้อง seed ด้วย role owner ก่อนใช้: แถว rollout ของ tenant, สิทธิ์ authoring ของผู้สร้างและผู้ตรวจ, และค่าอ้างอิงประเภทเคส/routing รายการตารางอยู่ใน [journey-round-one.md](journey-round-one.md#เปิดใช้)
3. ทั้งสอง worker ต่อฐานด้วย `APPLICATION_DATABASE_URL` (`dcontact_app`) และไม่มี host port

- ปิดได้โดยเอา `journey` ออกจาก `COMPOSE_PROFILES` และตั้ง `INTERACTION_OUTCOME_EVENTS=off` แล้วรัน `app` outcome ที่ค้างใน outbox จะถูกส่งเมื่อเปิดกลับ
- ถ้าเปิด `INTERACTION_OUTCOME_EVENTS` โดยไม่เปิด profile `journey` outcome จะถูกส่งเข้า topic โดยไม่มีผู้รับ และ worker ที่เปิดทีหลังจะไม่เห็น event ก่อนหน้า (consumer group ใหม่เริ่มที่ offset ล่าสุด)

## ผลการติดต่อของ tenant (AM3 #1236)

เปิดด้วย `DISPOSITIONS=on` ใน `solo.env` แล้วรัน `app` ไม่ต้อง build ใหม่ (image ต้องมี commit `f8b0bde1` ขึ้นไป) มีเพียง API ที่อ่านค่านี้ ถ้าเปิด profile `journey` ด้วย Journey ต้องเป็น image เดียวกับ API เพราะ event ของผลจะมี `dispositionCode`

- tenant ที่มีอยู่ได้ผลตั้งต้นสองตัวกับชุด Default จาก migration Admin จัดการต่อที่ Console **การกระจายงาน → ผลการติดต่อ**
- ทดลองทั้งเส้น: `apps/workspace/e2e-real/disposition-trial.spec.ts` (ต้องมี D-Phone ของ agent1000 ออนไลน์ ดู `dphone-sign-in.mjs`) ชุดนี้คืนค่าคิวเอง และเหลือผล `TRIAL_REFUND` ที่ปิดใช้ไว้
- ปิดได้ด้วย `DISPOSITIONS=off` แล้วรัน `app` Agent กลับไปเห็นสองปุ่มเดิม ประวัติยังแสดงชื่อผลที่บันทึกไว้

## ประวัติการตั้งค่า (AM6 #1321)

เปิดด้วย `CONFIG_HISTORY=on` ใน `solo.env` แล้วรัน `app` มีเพียง API ที่อ่านค่านี้ ไม่มี migration หน้าอยู่ที่ Console **ตั้งค่าองค์กร → ประวัติการตั้งค่า** เห็นเฉพาะ Admin และ compliance

- อ่านจากตาราง audit เดิมของแต่ละโมดูล จึงเห็นการเปลี่ยนที่เกิดก่อนเปิดด้วย
- ปิดได้ด้วย `CONFIG_HISTORY=off` แล้วรัน `app` ไม่กระทบการบันทึก audit

## บทบาทและสิทธิ์ (AM5a #1323)

เปิดด้วย `ROLES_PAGE=on` ใน `solo.env` แล้วรัน `app` มีเพียง API ที่อ่านค่านี้ ไม่มี migration หน้าอยู่ที่ Console **บุคลากร → บทบาทและสิทธิ์** อ่านอย่างเดียว เห็นเฉพาะ Admin และ compliance ปิดได้ด้วย `ROLES_PAGE=off`

## กติกาการรับงานของ Agent (AM4 #1325, #1329)

ไม่มี flag มี migration สองตัวที่ต้องรันก่อน `telephony` และ `app`:
`20270103090000_tenant_agent_policy` (Router อ่านกติกาทุกครั้งที่ offer หมดเวลา) และ `20270105090000_agent_policy_reason_optional`
ตั้งค่าที่ Console **ตั้งค่าองค์กร → สถานะและกติกา Agent** ค่าเริ่มต้นเหมือนเดิม (ไม่นับงานที่พลาด และบังคับเลือกเหตุผล)
ทดลอง: ปิดการบังคับเหตุผล แล้วให้ Agent เลือก "ไม่พร้อม · ไม่ระบุเหตุผล" ใน Workspace ต้องไม่แสดงเป็นช่วงพักอัตโนมัติ
ย้อนรุ่นได้ด้วยโค้ดเดิมโดยไม่ย้อน schema (โค้ดเดิมไม่อ่านคอลัมน์ใหม่ และ `reason_code` ที่เป็น null ใส่ `NOT NULL` กลับไม่ได้)

## บล็อกสายเข้า (AM8 #1327)

มี migration `20270104090000_inbound_block_rules` รันก่อน `telephony` และ `app` เพราะ Router ใน telephony อ่านตารางนี้ทุกสายเข้า
หน้าเปิดด้วย `INBOUND_BLOCKS=on` ใน `solo.env` (มีเพียง API ที่อ่านค่านี้) อยู่ที่ Console **การกระจายสาย → บล็อกสายเข้า** Admin เพิ่มและลบ Supervisor อ่าน
กฎที่มีอยู่ทำงานต่อแม้ปิดหน้า ทดลอง: บล็อกเบอร์ softphone 0810000001 ของ sim-carrier แล้วโทรเข้าเบอร์ของคิว ต้องได้ยินสัญญาณปฏิเสธ ไม่มีงานเกิดและจำนวนในหน้าเพิ่มหนึ่ง

## หน้า CRM ของสาย (#1340 B1)

migration `20270107090000_tenant_crm_url_settings` (ตารางตั้งค่าและ audit) หน้าเปิดด้วย `CRM_URL=on` ใน `solo.env` (มีเพียง API ที่อ่านค่านี้) อยู่ที่ Console **Integrations → หน้า CRM ของสาย** เฉพาะ Admin
ทดลอง: ตั้ง template `https://crm.example.com/c?p={phone}` เปิดแอป D-Phone บนคอมแล้วรับสายเข้า เบราว์เซอร์ต้องเปิดหน้านั้นสายละครั้ง สายที่ผู้โทรซ่อนเบอร์ต้องไม่เปิดและแอปบอก Agent

## Embed D-Phone ในระบบ CRM ของลูกค้า (#1340)

หน้า `/dphone/embed` ของ API โหลด script จาก `https://<SOLO_CONSOLE_HOST>/workspace/embed/dphone-embed.js` (ไฟล์ใน image `web` ที่ Caddy ให้บริการใต้ `/workspace/*`) ค่า `DPHONE_EMBED_SCRIPT_URL` และ `DPHONE_EMBED_CONNECT_SRC` ตั้งใน `infra/solo/app/docker-compose.yml` ของ service `api` แล้ว ไม่ต้องเพิ่มใน `solo.env` เพราะ Solo รันด้วย `NODE_ENV=development` ถ้าไม่ตั้ง API จะชี้ script และ CSP ไปที่ `http://localhost:5173` หน้ากรอบจึงว่าง รันไฟล์ใหม่ด้วย `solo-uat.sh app`

tenant ที่จะใช้ embed ต้องเปิดอีกสามอย่าง ขาดข้อใดก็ได้ `frame-ancestors 'none'` (ไม่ได้ seed ไว้ให้ tenant demo)

1. flag `dphone.embed.enabled` ของ tenant (ค่าเริ่มต้นปิด) ตั้งใน `tenant_ui_flags` ด้วยบัญชีเจ้าของฐาน:

   ```sql
   INSERT INTO tenant_ui_flags (tenant_id, flag_key, enabled, reason, updated_by_actor, updated_at)
   VALUES ('<tenant-id>', 'dphone.embed.enabled', true, 'Solo UAT embed', 'solo-operator', now())
   ON CONFLICT (tenant_id, flag_key) DO UPDATE SET enabled = true, reason = EXCLUDED.reason, updated_at = now();
   ```

2. entitlement `module_api_cti: true` ใน `tenant_plan_bindings.entitlements` ของ tenant ถ้า tenant ไม่มี binding เลย กติกาเดียวกับเมนู คือไม่ตัดด้วย entitlement แต่ถ้ามี binding อยู่แล้ว (เช่นที่เปิดแชตภายใน) ต้องเพิ่มคีย์นี้ใน binding เดิม
3. origin ของระบบ CRM ใน allowlist ของ tenant: Admin เพิ่มที่ Console **Integrations → dphone embedding** (`scheme://host[:port]` ไม่มี path) หน้า HTTPS เท่านั้น ยกเว้น `localhost` ที่ใช้ได้เฉพาะ environment ที่ไม่ใช่ production

ทดลอง: เปิดหน้า host ของ CRM ที่ฝัง `<dphone-launcher>` (ตัวอย่าง `examples/dphone-host/index.html`) ต้องเห็นหน้ากรอบ D-Phone ไม่ว่าง และ Console ของ Agent ที่ไม่มี Workspace เปิดอยู่ถือ lease ด้วย surface `embedded`

## WFM (#1073, #1202, #1222)

หน้า WFM ทั้งหมดให้บริการจาก API ส่วน service `wfm` ใน `infra/solo/app/docker-compose.yml` (หลัง compose profile `wfm`) คำนวณ adherence, กระดานสด และสถิติราย 15 นาทีที่ใช้พยากรณ์ worker อยู่ใน image `services` เดียวกับ API จึงไม่ต้อง build แยก

1. ใน `solo.env` ตั้ง `WFM_SCHEDULING=on`, `WFM_RTA=on`, `WFM_FORECAST=on` (ตัวหลังต้องมีตัวหน้าเปิดด้วย ไม่อย่างนั้น API ไม่ start) และเพิ่ม `wfm` ใน `COMPOSE_PROFILES` (คั่นด้วย comma กับ profile ที่มีอยู่) แล้วรัน `app`
2. ตรวจ log ของ service `wfm`: ต้องมี `wfm.service.started` ที่ `rta` และ `forecast` เป็น `true` และไม่มี `_failed`
3. หน้าปริมาณงานและกำลังคนวันนี้ (#1278) เปิดด้วย `WFM_INTRADAY=on` ต้องมีสามค่าข้างบนเปิดอยู่ และ service `wfm` ต้องเป็นรุ่นเดียวกัน ตรวจโดยเรียก `/api/v1/wfm/intraday/groups` แบบไม่มี token: ได้ 401 คือเปิดแล้ว ได้ 404 คือ flag ยังปิด
- ปิดได้โดยตั้งค่าเหล่านี้ทั้งหมดเป็น `off` และเอา `wfm` ออกจาก `COMPOSE_PROFILES` แล้วรัน `app` จากนั้นหยุด container `wfm` เอง เพราะ compose ไม่หยุด service ที่ profile ถูกปิด ข้อมูลที่สร้างไว้ยังอยู่

## โอนสายเข้าคิว (#1267)

- เปิดด้วย `CALL_TRANSFER=on` ใน `solo.env` แล้วรัน `app` (ไม่ต้องรัน `voice`) ปิดโดยเอาออกแล้วรัน `app` ซ้ำตอนไม่มีการโอนค้าง
- ต้องมีคิว managed ปลายทางที่เปิดอยู่และมี Agent คนอื่นเข้างาน ชุดทดลองใช้คิว "Trial Billing" ซึ่งปิดไว้เมื่อไม่ได้ทดลอง
- ชุดทดลอง: เปิด D-Phone ของ agent1000 และ agent1001 แล้วรัน `TRANSFER_TRIAL_DEVICES=<เครื่อง 1000>,<เครื่อง 1001> bash scripts/solo-transfer-trial.sh` ชุดนี้ restart Telephony และคืนทักษะกับปิดคิวให้เองตอนจบ

## LINE แชท (#1054)

เปิดด้วย `LINE_CHAT=on` ใน `solo.env` แล้วรัน `build` และ `app` (migration `20261128090000_line_chat_round_one` ถูก apply ในขั้น `app`) API ต้องมี `ACCOUNT_SECRET_KEY` อยู่แล้ว (ตัวเดียวกับ TOTP) รายละเอียดการทำงานอยู่ใน [line-chat.md](line-chat.md)

LINE จริงต้องเรียก webhook ผ่าน HTTPS จากอินเทอร์เน็ต แต่ Solo อยู่ในวง 192.168.31.x จนกว่าจะมี URL สาธารณะและ LINE OA ทดสอบ ให้ใช้ตัวจำลอง LINE ที่รันเป็น container บน VM app:

1. ใน `solo.env` ตั้ง `LINE_API_BASE_URL=http://line-simulator:8890`, `LINE_API_SIMULATOR=on` และเพิ่ม `line-sim` ใน `COMPOSE_PROFILES` (คั่นด้วย comma ถ้ามี `qm` อยู่แล้ว) แล้วรัน `app`
2. Admin ตั้งค่าที่ Console **การเชื่อมต่อ → ช่องทางลูกค้า → LINE**: Channel ID อะไรก็ได้, secret เป็นตัวอักษร hex 32 ตัว, token อะไรก็ได้ (ยกเว้น `reject-token`) แล้วเปิดใช้งาน
3. เปิด `https://<console host>/line-sim/` ใส่ webhook URL จากหน้าตั้งค่าและ secret เดียวกัน กด Save แล้วพิมพ์ในฐานะผู้ใช้ LINE ได้ ข้อความของ Agent และข้อความตอบอัตโนมัติขึ้นทางซ้าย
4. ตัวจำลองส่ง webhook เข้า `http://api:3000` ภายในวง container โดยใช้ path ของ URL ที่วาง (`LINE_SIMULATOR_WEBHOOK_ORIGIN`) จึงไม่ผ่าน nginx

- หน้าตัวจำลองไม่มี login และอ่าน secret ที่ใส่ไว้กลับได้ ใช้กับ secret ทดสอบเท่านั้น และเปิดได้เฉพาะ console host (workspace host ไม่มี path นี้) ตอน profile ปิด path นี้ตอบ 502
- ตัวจำลองเก็บข้อความในหน่วยความจำ รัน `app` ใหม่แล้วประวัติในหน้าตัวจำลองหาย (ข้อมูลใน D-Contact ยังอยู่)
- เปลี่ยนไปใช้ LINE จริง: ลบ `LINE_API_BASE_URL` และ `LINE_API_SIMULATOR` เอา `line-sim` ออกจาก `COMPOSE_PROFILES` รัน `app` แล้วบันทึก secret และ token จริงใหม่ในหน้าตั้งค่า (token ของตัวจำลองจะถูก LINE จริงปฏิเสธ)
- ปิดได้ด้วย `LINE_CHAT=off` แล้วรัน `app` ข้อจำกัดเหมือน Web Chat ([line-chat.md](line-chat.md#ข้อจำกัดของรอบแรก))

### LINE จริงผ่าน Cloudflare Tunnel

ให้ LINE เรียก webhook จากอินเทอร์เน็ตได้โดยไม่เปิดพอร์ตหรือใช้ IP สาธารณะ: service `line-tunnel` (`cloudflared`) บน VM app ต่อออกไปหา Cloudflare เอง (TCP 443 แบบ http2) แล้วส่งคำขอของ hostname สาธารณะ เช่น `line.secodev.app` เข้า Caddy ที่ `web:8091` ช่องนี้ไม่ publish บน host และรับเฉพาะ `POST /api/v1/line/webhook/<tenant id>/<channel id>` ทุกอย่างอื่นตอบ 404 container `line-tunnel` อยู่ใน network `line-edge` ที่มีแค่ `web` แม้ตั้ง service URL ใน dashboard ของ Cloudflare ผิด (เช่น `api:3000` หรือ `keycloak:8080`) ก็ไปถึงได้แค่ Caddy ซึ่ง `:8080` ตอบ 403 กับทุกอย่างที่ไม่ใช่ VM voice Console, API และ Keycloak จึงเข้าจากอินเทอร์เน็ตไม่ได้

ก่อนเริ่มต้องมี:

- LINE OA ทดสอบที่เปิด Messaging API แล้ว (Channel ID, Channel secret, Channel access token แบบ long-lived)
- โดเมนที่ใช้ nameserver ของ Cloudflare (plan free พอ)
- VM app ออก internet ได้ทาง TCP 443 ไปยัง Cloudflare (`region1.v2.argotunnel.com`, `region2.v2.argotunnel.com`) และ API ต้องเรียก `https://api.line.me` ได้ (ส่งข้อความ Agent, ตอบอัตโนมัติ, ดึง profile)

ขั้นตอน:

1. Cloudflare Zero Trust → Networks → Tunnels → Create a tunnel → Cloudflared ตั้งชื่อ เช่น `dcontact-solo-line` แล้วคัด token จากคำสั่งติดตั้ง (ส่วนที่ต่อจาก `--token`) ไม่ต้องติดตั้ง connector ตามหน้าจอ เพราะเรารันเป็น container
2. ในแท็บ Public Hostname ของ tunnel เพิ่ม subdomain `line` บนโดเมน เว้น path ว่าง (Caddy กรอง path เองแล้ว) และตั้ง service `HTTP` → `web:8091` Cloudflare สร้าง CNAME แบบ proxied ให้เอง (ไม่กระทบระเบียนอื่นของโดเมน) ถ้าเปิด Bot Fight Mode หรือกฎ WAF ที่ challenge bot ไว้ ให้ยกเว้น hostname นี้ เพราะ LINE เป็น bot ที่ตอบ challenge ไม่ได้
3. ใน `solo.env` เพิ่ม `CLOUDFLARE_TUNNEL_TOKEN=<token>` (ไม่ครอบ quote) และเพิ่ม `line-tunnel` ใน `COMPOSE_PROFILES` จากนั้นปิดตัวจำลอง: ลบ `LINE_API_BASE_URL` และ `LINE_API_SIMULATOR` แล้วเอา `line-sim` ออกจาก `COMPOSE_PROFILES` แล้วรัน `app` (ขั้น `app` ตรวจว่ามี token เมื่อเปิด profile และสร้าง `web` ใหม่ทุกครั้งเพื่อโหลด Caddyfile) จากนั้นลบตัวจำลองที่ยังรันอยู่ด้วย `docker compose --env-file solo.env --profile line-sim rm -sf line-simulator` ใน `/opt/dcontact-solo/app` เพราะ `up -d` ไม่หยุด service ของ profile ที่เอาออก
4. ตรวจว่า tunnel ขึ้นแล้ว: `docker compose logs line-tunnel` ต้องมี `Registered tunnel connection` และหน้า Tunnels แสดงสถานะ Healthy จากเครื่องใดก็ได้ `curl -i https://line.<โดเมน>/` ต้องได้ 404 body ว่าง (จาก Caddy) และ `curl -i -X POST https://line.<โดเมน>/api/v1/line/webhook/$(uuidgen)/$(uuidgen)` ต้องได้คำตอบจาก API (404 ที่มี body) ถ้าได้ 502 หรือ 530 แปลว่า tunnel ไปไม่ถึง `web:8091`
5. Admin บันทึก Channel ID, secret และ token จริงที่ Console **การเชื่อมต่อ → ช่องทางลูกค้า → LINE** (ค่าของตัวจำลองใช้กับ LINE จริงไม่ได้) เลือกคิวและเปิดใช้งาน
6. คัด Webhook URL จากหน้าตั้งค่า แล้ว**เปลี่ยน host เป็น `https://line.<โดเมน>`** (หน้านี้แสดง URL ตาม console host ซึ่งเข้าจากภายนอกไม่ได้) ใส่ใน LINE Developers → Messaging API → Webhook URL เปิด Use webhook แล้วกด Verify ต้องได้ Success
7. ใน LINE Official Account Manager ปิดข้อความตอบกลับอัตโนมัติและข้อความทักทายของ OA แล้วแอด OA จากมือถือและทักแชททดสอบ

- token ของ tunnel เป็นความลับระดับเดียวกับ secret อื่นใน `solo.env` ใครถือ token รัน connector ของ tunnel นี้ได้ ถ้ารั่วให้ refresh token ในหน้า tunnel แล้วรัน `app` ใหม่
- container `line-tunnel` ได้แค่ token ไม่ได้ `solo.env` ทั้งไฟล์ และไม่มี host port
- Caddy `:8091` ตั้ง `X-Forwarded-For` จาก `Cf-Connecting-Ip` เพดานต่อ IP ของ webhook (1200 ครั้งต่อนาที) จึงนับตาม IP ผู้เรียกจริง คนนอกที่ยิงถี่ไม่กินโควตาของ LINE ใช้ได้เพราะ `:8091` มี cloudflared เป็นผู้เรียกเพียงตัวเดียวและ Cloudflare edge เขียนทับ header นี้เสมอ
- ปิด: เอา `line-tunnel` ออกจาก `COMPOSE_PROFILES` แล้วรัน `app` ขั้น `app` ลบ container `line-tunnel` ให้เอง (ทำเองได้ด้วย `docker compose --env-file solo.env --profile line-tunnel rm -sf line-tunnel` บน VM) ตรวจด้วย `docker ps | grep line-tunnel` ต้องไม่มี LINE จะ Verify ไม่ผ่านและส่งข้อความไม่เข้า (LINE ไม่ส่ง webhook ซ้ำย้อนหลังให้ ข้อความระหว่างปิดหาย)

## D-Phone มือถือจากอินเทอร์เน็ต (#1121)

ให้แอป D-Phone บน Android (#1115) เข้าสู่ระบบ register และรับสายผ่าน 4G ได้ โดย Solo ยังอยู่ในวง 192.168.31.x และไม่ต้องเปิด inbound ที่ firewall office

```text
มือถือ ──HTTPS/WSS──▶ Cloudflare ──tunnel──▶ web:8093 (Caddy) ──▶ api / keycloak / nginx .206 /sip-ws
มือถือ ──UDP 3478──▶ TURN (GCP 34.87.188.19) ◀──WireGuard udp/443──▶ FreeSWITCH .206
```

### TURN และ WireGuard (ทำแล้ว 3 ธันวาคม 2569)

- VM `dcontact-turn` ใน GCP project `koridev` (e2-small, Debian 12, asia-southeast1-b) IP คงที่ `dcontact-turn` = `34.87.188.19` (internal `10.148.0.3`) firewall `dcontact-turn` เปิด udp/tcp 3478, udp 49160–49359 (relay) และ udp 443 (WireGuard)
- coturn (`/etc/turnserver.conf`): `use-auth-secret` realm `dcontact-solo-uat`, ไม่มี TLS, ไม่มี TCP relay, ปฏิเสธ peer ในวงภายในทุกวงยกเว้น `allowed-peer-ip=192.168.31.206` secret อยู่ใน `~/.config/dcontact-solo/turn.env` ของเครื่อง operator
- WireGuard: VM `wg0` (10.77.0.1, listen udp/443) ↔ `.206` `wg-quick@dcturn` (10.77.0.2, keepalive 25)
  - firewall office ส่ง UDP ขาออกได้แค่บางพอร์ต (443, 1194, 4500, 8443 ผ่าน; 51820 และช่วง relay ไม่ผ่าน) จึงใช้ udp/443
  - `.206` ส่งทุกอย่างที่ไป `34.87.188.19` เข้าท่อ (table 51900 + `ip rule ... not fwmark 0xd17c`) ยกเว้นแพ็กเก็ตของท่อเอง
  - VM ทำ DNAT แพ็กเก็ตจากท่อที่ส่งไป `34.87.188.19` เข้า coturn และ SNAT ขากลับเป็น `34.87.188.19` FreeSWITCH จึงเห็น relay ที่ IP/พอร์ตเดียวกับใน ICE candidate
  - ทั้งสองฝั่งติดตั้งนอก `solo-uat.sh` deploy ใหม่ไม่ลบ
- ทดสอบ: client ขอ relay แล้วรับส่งกับตัวรับบน `192.168.31.206` ได้ทั้งสองทิศ (FreeSWITCH ส่งก่อนหรือมือถือส่งก่อน)
- ปิด: `sudo systemctl disable --now wg-quick@dcturn` บน `.206` และลบ VM, IP, firewall `dcontact-turn` ใน GCP

### ค่าใน `solo.env`

| ค่า | ใช้กับ | ตัวอย่าง |
|---|---|---|
| `SIP_TURN_URLS`, `SIP_TURN_SECRET`, `SIP_TURN_TTL_SECONDS` | API ออกรหัส TURN อายุสั้นต่อ SIP lease (username `<หมดอายุ>:<lease id>`) | `turn:34.87.188.19:3478?transport=udp`, secret เดียวกับ coturn, `86400` |
| `SOLO_TURN_RELAY_IP` | FreeSWITCH รับ relay candidate (ACL `dcontact_webrtc_candidates`) ต้องรัน `voice` | `34.87.188.19` |
| `SOLO_PHONE_HOST` | Caddy `:8093` ตอบเฉพาะ host นี้ | `phone.secodev.app` |
| `KEYCLOAK_ADDITIONAL_ISSUERS` | API ยอมรับ token ที่ออกผ่าน host ของมือถือ | `https://phone.secodev.app/auth/realms/dcontact` |
| `SIP_BROWSER_NODES_JSON` → `publicWssUrl` | เครื่องชนิด `mobile` ได้ WSS สาธารณะ เครื่องอื่นใช้ `wssUrl` เดิม | `wss://phone.secodev.app/sip-ws` |

Keycloak ใน Solo ไม่ตั้ง hostname ตายตัวแล้ว (`KC_HOSTNAME_STRICT=false`) ใช้ host ตาม request Caddy ส่ง `/auth` ให้เฉพาะ host ของ Console, Workspace และมือถือ token ที่ออกผ่าน host ไหนจะมี issuer ของ host นั้น script ที่ขอ token ผ่าน `http://keycloak:8080` ตรง ๆ จะได้ issuer ภายในที่ API ไม่รับ ให้ขอผ่าน `KEYCLOAK_ISSUER` แทน

### Route ใน Cloudflare (owner ทำใน dashboard)

ใน tunnel `dcontact-line-webhook` → Routes → Published application: `phone.secodev.app` → `HTTP` → `web:8093` เว้น path ว่าง ไม่ตั้ง challenge หรือ Bot Fight Mode กับ host นี้ เพราะแอปอ่านหน้า challenge ไม่ได้

`:8093` เปิดแค่ path ที่แอปใช้: API ของ Agent (`/api/v1/workspace/agent/*`, `/api/v1/me/work-session`), socket `/api/v1/workspace-session` และ `/api/v1/voice-devices/socket`, code flow ของ realm `dcontact` (`openid-connect/auth|token|logout|revoke|certs`, `.well-known/openid-configuration`, `login-actions/authenticate|required-action`, `/auth/resources`) และ `/sip-ws` ส่วนอื่นตอบ 404 (ไม่มี reset รหัสผ่าน, introspection, userinfo, device flow จากอินเทอร์เน็ต)

Keycloak ของ Solo ถูกตั้งด้วย `scripts/keycloak-solo-hardening.mjs` (ขั้น `app` รันให้): ล็อกบัญชีชั่วคราวเมื่อใส่รหัสผิด 10 ครั้ง ทั้งหน้า login และ password grant และปิด client `dcontact-events-demo`/`-two` ที่ secret อยู่ใน Git การเรียก Keycloak ผ่าน backchannel `http://keycloak:8080` ต้องส่ง `X-Forwarded-Host`/`-Proto`/`-Port` ของ host สาธารณะ (People และ seed ทำแล้ว) ไม่เช่นนั้นลิงก์ในอีเมลและ issuer จะเป็น host ภายใน

ลูกค้าของสายบนมือถือ (#1115): `:8093` เปิดเฉพาะ `GET /api/v1/customer-360/work/<uuid>/customer` ของ Cus360 และ API ตรวจ token ที่ออกผ่าน host ของมือถือกับ Keycloak ภายใน stack (`C360_WORK_KEYCLOAK_BACKCHANNEL_URL` ใน compose) ใต้ host นั้น tenant ต้องมี entitlement `module_dphone_customer: true` ด้วย

QR ตั้งค่ามือถือสำหรับทางนี้ใช้ `api=https://phone.secodev.app` และ `iss=https://phone.secodev.app/auth/realms/dcontact`

## Phone โทรเบอร์ภายนอกจากเบอร์ (#1112)

ขั้นที่ 1 ของ [ADR-040](adr/040-phone-number-approval.md) ผู้ใช้ขอโทรเบอร์ผ่าน `POST /api/v1/phone/calls` แล้ว D-Phone ของผู้ใช้ดังก่อน รับแล้วต่อถึงเบอร์ปลายทางผ่าน sim-carrier

- `solo.env` ของ operator: `PHONE_NUMBER_HASH_KEY` (ยาวอย่างน้อย 32 ไบต์ ค่าเดียวกันทั้ง API และ Telephony ทั้งสองอ่านจาก `solo.env`) แล้วรัน `build` และ `app` (migration `20261211090000_phone_calls` ถูก apply ในขั้น `app`) ห้ามเปลี่ยน key ระหว่างมีคำขอค้าง เพราะ Telephony ตรวจ HMAC ของเบอร์ซ้ำ
- Keycloak realm เดิมไม่ import ใหม่ ต้องสร้าง role `phone.use` และให้ผู้ใช้ทดสอบเอง (`kcadm.sh` ใน container keycloak ใช้ `--server http://localhost:8080/auth` และ `--config /tmp/...` เพราะ HOME เขียนไม่ได้)
- เปิด entitlement `module_phone: true` ใน `tenant_plan_bindings.entitlements` ของ tenant และ tenant ต้องตั้งค่าโทรออก (#1129) แล้ว
- โทรได้เฉพาะผู้ใช้ role `AGENT` ที่มี extension และมี D-Phone ที่เลือกไว้ Workspace บน Solo เป็นโหมด device-hub
- ชุดทดลอง: เปิด D-Phone desktop ต่อ Solo พร้อม `--remote-debugging-port=9333` ลงชื่อ agent1000 ก่อน แล้วรัน `bash scripts/solo-phone-trial.sh` (โทรถึง 0810000004 ซึ่ง baresip รับเอง และต้องมี DNC ที่ 0810000005 ชั่วคราว)
- ชุดทดลองขั้นที่ 2 (หน้า Phone): `bash scripts/solo-phone-trial.sh phone-ui-trial` โทรจากพื้นที่ Phone ใน Workspace ห้าแบบ (วางจาก Workspace, ลูกค้าวางผ่าน `ctrl_tcp`, วางที่ D-Phone, ปฏิเสธที่ D-Phone, วางตอน D-Phone ยังดัง) แล้วตรวจแถว `phone_calls`; ไม่ต้องใช้ DNC; รันชุดเดียวต่อครั้ง เพราะ Playwright ล้าง `test-results-real` ทุกรอบ
- ชุดทดลองขั้นที่ 1 (`phone-call-trial`) ต้องเพิ่ม DNC ที่ 0810000005 ก่อนทุกครั้ง ถ้าไม่มี สายจะถูกโทรออกจริงและชุดทดลองล้ม
- ขั้นที่ 3 สายเข้าเบอร์ Phone: `sim-carrier` เพิ่ม DID `021000013` → รหัส `3000` ใน voice edge แล้วผูกรหัสกับผู้ใช้ด้วย SQL ของ operator บนฐาน `dcontact` (ตาราง `phone_inbound_routes` แอปอ่านได้อย่างเดียว) ตามตัวอย่างใน [employee-phone.md](plans/employee-phone.md) บน Solo ผูก `3000` กับ agent1000 แล้ว
- `voice` ไม่ restart FreeSWITCH (ยกเว้นเมื่อ service ใน compose เปลี่ยน) จึงไม่โหลด dialplan ใหม่ หลังแก้ `pstn.xml` ให้คัดลอก `/solo-freeswitch/base/dialplan/pstn.xml` ไปที่ `/etc/freeswitch/dialplan/` ใน container แล้ว `HOME=/etc/freeswitch fs_cli -x reloadxml` (ไฟล์นี้ไม่มี placeholder ของ entrypoint)
- ชุดทดลองขั้นที่ 3: `bash scripts/solo-phone-trial.sh phone-inbound-trial` softphone 0810000004 โทรเข้า 021000013 หกแบบ (รับที่ D-Phone แล้ววางจาก Workspace พร้อมตรวจว่ากดเปิดรับสายระหว่างสายได้ 409 `PHONE_CALL_ACTIVE`, ปฏิเสธที่ D-Phone, ปฏิเสธจาก Workspace, ผู้โทรวางก่อน, ไม่มีคนรับ 30 วินาที, Agent ที่เปิดรับสายแล้วได้สายไม่ว่าง); Workspace ที่เปิดใหม่ยึด work session เดิมและปล่อย D-Phone ชุดทดลองจึงเลือกเครื่องซ้ำจนมี SIP credential ของ session ใหม่ก่อนโทร
- push ปลุกมือถือ (#1112): Firebase project `d-contact-d-phone` (บัญชีของ owner แผน Spark) ตั้ง `DPHONE_FCM_SERVICE_ACCOUNT_B64` = base64 ของ service account key ใน `solo.env` (Telephony อ่าน ไม่มี = ไม่ส่ง push) build APK ด้วย `DPHONE_GOOGLE_SERVICES_FILE=<path ของ google-services.json>`; ทั้งสองไฟล์ไม่อยู่ใน repo; key ผิดรูปแค่ปิด push (log `push disabled`) ไม่ทำให้ Telephony ล่ม; `pstn.xml` ขยาย `park_timeout` เป็น 60 วินาทีให้ครอบเวลารอปลุก 15 วินาทีกับเวลาดัง 30 วินาที ต้องคัดลอกเข้า container แล้ว `reloadxml` ตามข้อด้านบน
- ปิด: ลบ `PHONE_NUMBER_HASH_KEY` แล้วรัน `app` (API ตอบ `PHONE_NOT_CONFIGURED` และ Telephony ไม่ dispatch) หรือเอา `module_phone` ออกจาก tenant

## click-to-call ของ D-Phone embed โทรออกเบอร์ sandbox (#1359)

owner อนุมัติ 19 ธันวาคม 2569 ให้เปิด Voice Delivery Gate **เฉพาะ Solo** ที่อื่นยังปิดตามเดิม (dev, UAT E1 และ production ไม่แตะ)
ก่อนเปิด embed ตอบ `unavailable` + `OUTBOUND_VOICE_DISABLED` เมื่อสวิตช์ของ deployment ยังปิด และ `VOICE_SCOPE_DISABLED` เมื่อ tenant ยังไม่มี rollout

สิ่งที่ต้องเป็นจริงพร้อมกัน:

| ชั้น | ค่า | ที่มา |
| --- | --- | --- |
| สวิตช์ deployment | `OUTBOUND_VOICE_DELIVERY_ENABLED=true` อ่านโดย API และ Telephony | `solo.env` (compose ส่ง `solo.env` ให้ทั้งสองอยู่แล้ว ไม่ต้องแก้ compose) |
| tenant | `SOLO_VOICE_TENANT_ID=<UUID ของ tenant>` (demo = `2da57d31-e7fd-44c2-81bb-c364fab9abcb`) | `solo.env` |
| rollout ต่อ tenant | `dl_voice_scope_gates` node `fs-solo` สถานะ `SANDBOX`, technical switch เปิด, เพดาน 6/นาที 200/วันต่อ tenant และ 3/นาที 100/วันต่อ Agent | คำสั่ง `click-to-call on` |
| allowlist | Agent ที่ active และมี extension `1xxx` ทุกคน x เบอร์ใน `SIP_TEST_CUSTOMERS` (ค่าเริ่มต้น 24 ชั่วโมง ปรับได้ 1-168) | คำสั่ง `click-to-call on` |
| ลูกค้าทดสอบ | contact + identity PHONE `1990`, `1991`, `1992` ใน tenant (สร้างให้ถ้ายังไม่มี) | คำสั่ง `click-to-call on` |
| Contact Governance | purpose `SERVICE` ช่อง `VOICE` ต้อง ALLOW (ตรวจจริงตอนทดลอง) | Governance ปกติ |

เส้นทางที่ปลอดภัยโดยโครงสร้าง:

- API ยอมให้ click-to-call เฉพาะเบอร์ `^1[0-9]{3}$` ที่ตรงกับ identity ของ tenant และ Telephony ตรวจ `^1[0-9]{3}$` ซ้ำก่อนสั่ง `originate`
- ขาลูกค้าใช้ template เริ่มต้น `user/{extension}@dcontact.local` ซึ่ง FreeSWITCH ส่งต่อให้ directory แล้วตอบเป็น `loopback` เข้า `dcontact-test-customer` ตาม `SIP_TEST_CUSTOMERS` ไม่มีทางออก trunk `lan-sim`/`sim-carrier`
  `FREESWITCH_VOICE_TARGET_DIAL_TEMPLATE` และ `FREESWITCH_AGENT_DIAL_TEMPLATE` ต้องไม่ตั้งบน Solo (ขาลูกค้าใช้ค่าหลังเป็นตัวสำรอง) คำสั่ง `click-to-call on` ปฏิเสธด้วย `SOLO_DIAL_TEMPLATE_FORBIDDEN` และ Telephony บน node `fs-solo` ปฏิเสธ originate เองถ้า template ของขาลูกค้าไม่ใช่ `user/{extension}@{domain}`
- Telephony โทรทุก tenant ด้วย `FREESWITCH_SIP_DOMAIN` เดียว (ค่าเริ่มต้น `dcontact.local`) คำสั่ง `on` จึงปฏิเสธ (`SOLO_SIP_DOMAIN_MISMATCH`) ถ้า `sipDomain` ของ tenant ไม่ตรงกับค่านั้น
- `FREESWITCH_VOICE_CODEC_STRING` ไม่ต้องตั้ง (ตั้งเมื่อไม่มีเสียงเท่านั้น เช่น `PCMU,PCMA`)
- คำสั่งปฏิเสธถ้า `TELEPHONY_NODE_ID` ไม่ใช่ `fs-solo`, `NODE_ENV=production`, `SIP_TEST_CUSTOMERS` ว่างหรือมีเบอร์นอก `1xxx`, หรือ gate ของ tenant เป็น `CAPPED_PILOT`/killed
- `on` ปิด technical switch ก่อนตรวจอย่างอื่นเสมอ (ถ้ามี scope อยู่แล้ว) จึงไม่มีกรณีที่ปฏิเสธแล้ว gate ยังเปิดค้าง `off` ทำงานได้ไม่ว่าค่าอื่นใน `solo.env` จะเป็นอย่างไร
- ตั้งแต่ขั้นปิด switch แรกของ `on` จนถึงขั้นเปิดสุดท้าย ทุกขั้นตรวจเวอร์ชันของ gate ต่อเนื่อง ถ้า `off` ถูกรันพร้อมกัน `off` ชนะและ `on` จบด้วย `SOLO_SWITCH_CHANGED_DURING_ON` ถ้ายังไม่มี scope (รัน `on` ครั้งแรก) `off` ที่มาก่อน scope ถูกสร้างไม่มีอะไรให้ปิด จึงไม่ขัด `on`
- `on` เพิกถอน allowlist ของเบอร์ที่ถูกเอาออกจาก `SIP_TEST_CUSTOMERS` และของ Agent ที่ไม่เข้าเกณฑ์แล้ว `status` แสดงจำนวนรายการและเวลาหมดอายุล่าสุดของ allowlist

ลำดับ (owner สั่ง deploy เอง):

1. เพิ่มใน `solo.env`: `OUTBOUND_VOICE_DELIVERY_ENABLED=true` และ `SOLO_VOICE_TENANT_ID=<UUID>`
2. `bash infra/solo/bin/solo-uat.sh app` (API และ Telephony ถูกสร้างใหม่ให้อ่านค่า)
3. `bash infra/solo/bin/solo-uat.sh click-to-call on` (หรือ `click-to-call on 72` ให้ allowlist 72 ชั่วโมง) รันซ้ำได้และต่ออายุ allowlist
4. `bash infra/solo/bin/solo-uat.sh click-to-call status` ต้องเห็น `businessState: SANDBOX`, `technicalSwitchOn: true`, `runtimeEnabled: true`
5. ทดลองจากหน้า host ตัวอย่างของ embed ([dphone-embed](dphone-embed/README.md)): ให้ D-Phone ของ agent1000 online กดโทร `1990` แล้วต้องได้ `dialing`
   D-Phone ดังก่อน รับแล้วต่อถึง `1990` (บี๊บสองครั้งและ echo) `1991` ไม่รับ `1992` สายไม่ว่าง เบอร์อื่นต้องได้ `blocked`/`unavailable` ไม่มีสายออก

ปิด:

- ถ้า `on` ล้มกลางทาง technical switch ยังปิด (เปิดเป็นขั้นสุดท้าย) แก้สาเหตุแล้วรันซ้ำ
- `bash infra/solo/bin/solo-uat.sh click-to-call off` (ไม่ต้อง deploy) หยุด**คำขอใหม่**: click-to-call ถัดไปได้ `VOICE_SCOPE_DISABLED`
  แต่คำสั่ง `call.originate` ที่อยู่ใน Kafka แล้วอาจยังโทรออกได้จนหมดคิว และสายที่คุยอยู่ไม่ถูกตัด (วางสายที่ D-Phone)
  ถ้า template ของขาลูกค้าบน `fs-solo` ถูกเปลี่ยนหลัง `on` Telephony ทิ้งคำสั่ง originate พร้อม log `SOLO_CUSTOMER_LEG_TEMPLATE_REFUSED` (ไม่ throw เพราะ consumer ไม่มี DLQ) งานโทรออกนั้นไม่มีสายเกิดขึ้น Agent เห็น `dialing` แล้วไม่มีสาย Telephony แจ้ง API ในรอบตรวจถัดไป (ไม่เกินราว 15 วินาที) ว่าไม่ได้สั่งโทร API ปิด interaction เป็น `ABANDONED` Agent กลับมาพร้อมรับงาน และงานเสียงใน delivery ปิดเป็น `PROVIDER_REJECTED` (ไม่นับเป็น attempt) ถ้า Telephony restart ก่อนแจ้ง interaction จะปิดเมื่อครบ 3 นาที และงานใน delivery ค้างเป็น `SUBMITTING` รอ reconcile ให้ลบ template ออกจาก `solo.env` ก่อนเปิดใช้
  Telephony ยังไม่ตรวจ gate ซ้ำตอนรับคำสั่ง (ทำได้ภายหลังถ้าต้องการให้ `off` กันคำสั่งค้างด้วย)
- ปิดทั้ง deployment: เอา `OUTBOUND_VOICE_DELIVERY_ENABLED` ออกจาก `solo.env` (หรือตั้ง `false`) แล้วรัน `app` ได้ `OUTBOUND_VOICE_DISABLED` และ Telephony ไม่ส่ง originate อีก

## Platform Console: trunk และเบอร์ (#1194)

Platform API และ Platform Console อยู่หลัง compose profile `platform` เปิดที่ `https://<SOLO_CONSOLE_HOST>:8443`
(nginx บน voice VM พอร์ต 8443 → app VM `:8082`) ไม่ต้องเพิ่ม DNS หรือบรรทัดใน `/etc/hosts`
8443 รับเฉพาะ `SOLO_PLATFORM_ALLOWED_CIDRS` (ค่าเริ่มต้น `192.168.31.0/24 192.168.253.0/24` คือ LAN และ VPN ของสำนักงาน)

เปิด:

1. เพิ่ม `platform` ใน `COMPOSE_PROFILES` ของ `solo.env`
2. `data` สร้าง `SOLO_VOICE_EDGE_PLATFORM_PASSWORD` (ถ้ายังไม่มี) แล้วรัน `schema.sql` และ `grant-platform.sql` (role `voice_edge_platform`)
3. `build` สร้าง image `dcontact-solo/platform` และ `dcontact-solo/platform-console` เพิ่ม
4. `app` ตั้ง client `platform-console`/`dcontact-platform-api` และ flow password + OTP ใน Keycloak (ไม่สร้าง dev user)
5. `voice` เพิ่ม listener 8443 ของ nginx (recreate nginx และ restart Telephony: ทำตอนไม่มีสาย)
6. `platform-operator <username> <email>` สร้าง platform operator
   - รหัสชั่วคราวอยู่ใน `platform-operators.env` ข้าง `solo.env` (mode 600, ไม่ส่งไปเครื่องไหน)
   - ครั้งแรกที่เข้า Keycloak บังคับเปลี่ยนรหัสและตั้งแอป TOTP ถ้าหน้า Console ขึ้นว่าต้องใช้ OTP ให้ออกจากระบบแล้วเข้าใหม่ด้วยรหัส OTP
   - subject ของผู้ใช้ถูกเพิ่มใน `SOLO_PLATFORM_OPERATOR_ALLOWLIST` จึงแก้ไขได้ ผู้ที่มี role แต่ไม่อยู่ในรายการอ่านอย่างเดียว
   - บรรทัดที่ลงท้าย `# pending` คือรหัสที่ Keycloak ยังไม่ยืนยันว่าสร้างผู้ใช้สำเร็จ (ใช้ไม่ได้ถ้าชื่อนั้นมีอยู่แล้ว)
   - ถ้าคำสั่งล้มหลังสร้างผู้ใช้แล้ว รหัสยังอยู่ในไฟล์ ลบผู้ใช้ใน Keycloak admin (SSH tunnel พอร์ต 8081) ก่อนรันซ้ำด้วยชื่อเดิม

ปิด: เอา `platform` ออกจาก `COMPOSE_PROFILES` แล้วรัน `app` ซึ่งหยุดและลบ `platform-api`/`platform-console`
(8443 ตอบ 502 จนกว่าจะเปิดใหม่)

ข้อจำกัด:

- ไม่มี platform worker ปุ่มสร้าง tenant ใน Platform Console สร้างคำขอที่ค้างที่รอเริ่ม tenant ของ Solo ยังมาจาก `solo-uat-seed`
- `data` และ `sim-carrier` ไม่เปิด trunk กลับหรือรีเซ็ตเพดานสายที่แก้ผ่าน Console แล้ว (ปรับเฉพาะ IP ตาม `solo.env`)
  แต่ trunk `lan-sim`/`sim-carrier`, tenant `dcontact.local` หรือเบอร์ seed ที่ถูก **ลบ** ผ่าน Console จะถูกสร้างกลับแบบเปิดเมื่อรันซ้ำ
