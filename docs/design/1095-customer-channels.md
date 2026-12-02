# #1095 ช่องทางลูกค้า: UX ของ Console

สถานะ: ร่างของ ux-designer (2 ธันวาคม 2569) Lead ใช้ตัวเลือกที่แนะนำเป็นสมมติฐาน
Mockup: `mockups/proposals/1095-customer-channels.html` (view `list`, `picker`, `detail` และ state ในแถบบน)

หลักของรอบนี้ ("ไม่เกินลายเส้น"): ใช้ token และ component ของ `@d-contact/ui-react` ที่มีอยู่
(`Table`, `Button`, `TextField`, `Select`, `Switch`, `StatusChip`, `Dialog`, `toastQueue`) และโครงการ์ดของหน้า
Web Chat/LINE เดิม ไม่มีภาพประกอบ ไม่มีการ์ด "เร็ว ๆ นี้" ไม่มี component ใหม่ที่มีหน้าตาใหม่

## 1. ผู้ใช้และงาน

Admin ของ tenant (`ui-principles.md`) เพิ่มและแก้ช่องทางนาน ๆ ครั้ง ต้องแยกได้ทันทีว่าแถวไหนคือเว็บไหนหรือ OA ไหน
และมั่นใจว่าปิดช่องทางหนึ่งไม่กระทบอีกช่องทาง Supervisor เปิดดูได้อย่างเดียว Agent ไม่เข้าหน้านี้
แต่เห็นชื่อช่องทางในห้องแชท (งาน Workspace แยก ไม่อยู่ใน spec นี้)

## 2. เมนูและ URL

**แนะนำ: รวม Web Chat และ LINE เป็นเมนูเดียว** ใน area `integrations` section `channels` (หัวข้อ "ช่องทางลูกค้า" มีอยู่แล้ว)

| เดิม                                                                               | ใหม่                                                                                                                   |
| ---------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `WEBCHAT_SETTINGS_APP` (`webchat-settings`), `LINE_SETTINGS_APP` (`line-settings`) | `CUSTOMER_CHANNELS_APP` id `customer-channels`, path `/?view=customer-channels`, roles `supervisor`, `admin`           |
| แสดงตาม flag ของตัวเอง                                                             | แสดงเมื่อ `WEBCHAT=on` หรือ `LINE_CHAT=on` อย่างน้อยหนึ่งตัว (`navigationApps` แทรกหลัง `dphone-embedding` ครั้งเดียว) |
| label "Web Chat" / "LINE"                                                          | label item `navigation.apps.customerChannels` = "ช่องทางทั้งหมด" / "All channels" (ไม่ซ้ำกับหัว section)               |

Route (query เดียวกับหน้าอื่นของ Console, ไม่มี PII, id เป็น uuid):

| URL                                                               | หน้า                        |
| ----------------------------------------------------------------- | --------------------------- |
| `/?view=customer-channels`                                        | รายการ                      |
| `/?view=customer-channels&type=webchat&id=<uuid>`                 | รายละเอียด/แก้ไข            |
| `/?view=customer-channels&type=line&new=1`                        | สร้างใหม่ของชนิดนั้น        |
| `/?view=webchat-settings`, `/?view=line-settings` (bookmark เดิม) | `replaceState` ไปหน้ารายการ |

เปิด/ปิดรายละเอียดเป็น history entry (`pushState` + `popstate`) ตาม precedent ของ `journey-authoring.tsx`
หลังสร้างสำเร็จใช้ `replaceState` เปลี่ยน `new=1` เป็น `id=<uuid>` เพื่อให้ Back กลับรายการ ไม่กลับฟอร์มสร้าง
`appId` ของ `ConsoleShell` เป็น `customer-channels` ทั้งสามหน้า ลบ `webchat-settings`, `line-settings` ออกจาก
`console-navigation.tsx` แล้วเพิ่ม `customer-channels`

## 3. Registry ของชนิดช่องทาง (โค้ด)

ไฟล์ใหม่ `apps/console/src/customer-channels/registry.ts` เพิ่มชนิดใหม่ = เพิ่มหนึ่ง entry + หน้า detail ของมัน
หน้ารายการและ picker ไม่ต้องแก้

```ts
export type ChannelTypeSlug = 'webchat' | 'line'; // later: 'facebook' | 'whatsapp' | 'email'

export interface ChannelSummary {
  id: string;
  type: ChannelTypeSlug;
  displayName: string;
  hasIcon: boolean;
  enabled: boolean;
  queueName: string | null;
  /** short text for the "connected to" column, already localized by the definition */
  target: { key: string; values?: Record<string, string | number> } | null;
  revision: number;
}

export interface ChannelTypeDefinition {
  slug: ChannelTypeSlug;
  channelType: 'WEBCHAT' | 'LINE'; // value of ChannelType enum
  labelKey: string; // customer-channels:types.<slug>.label
  descriptionKey: string; // shown in the type picker
  markKey: string; // letter on the default icon tile
  identityToken: 'webchat' | 'line'; // --dc-channel-<token>-bg / -fg
  /** null = feature off in this deployment (API answered 404) */
  list(): Promise<ChannelSummary[] | null>;
  iconUrl(id: string): string;
  Detail: ComponentType<{ id: string | null; onSaved(id: string): void; onBack(): void }>;
}

export const CHANNEL_TYPES: readonly ChannelTypeDefinition[] = [webchatType, lineType];
```

ชนิดที่ "เปิดอยู่" ตัดสินจาก server: หน้ารายการเรียก `list()` ของทุกชนิดพร้อมกัน ชนิดที่ได้ 404 ถือว่าปิดใน deployment
นี้ ไม่แสดงในตารางและใน picker (ไม่แสดงเป็น disabled) ลำดับในตารางและ picker = ลำดับใน `CHANNEL_TYPES`

## 4. หน้ารายการ

โครงอ้าง `mockups/history.html` (ตาราง) แต่ไม่มี filter และ pagination: จำนวนช่องทางต่อ tenant คาดว่าหลักหน่วยถึงสิบ

1. หัวหน้า: H1 "ช่องทางลูกค้า" + คำอธิบายหนึ่งบรรทัด ปุ่ม `Button variant="primary"` "เพิ่มช่องทาง" ชิดขวา (Admin เท่านั้น)
2. Supervisor: banner `readOnly` แบบเดียวกับหน้าเดิม ไม่มีปุ่มเพิ่ม
3. การ์ดตาราง: หัวการ์ด "{{count}} ช่องทาง" แล้ว `Table` (`aria-label` = หัวการ์ด, `onRowAction` เปิดรายละเอียด)

| คอลัมน์                     | เนื้อหา                                                                | หมายเหตุ                                                      |
| --------------------------- | ---------------------------------------------------------------------- | ------------------------------------------------------------- |
| ชื่อช่องทาง (`isRowHeader`) | icon 24px + ชื่อเป็นปุ่ม ghost แบบ `j5-link`                           | ตัดด้วย ellipsis + `title` ชื่อเต็ม; กว้างสุด ~38%            |
| ชนิด                        | ข้อความ "Web Chat" / "LINE"                                            | ไม่ใช้ `Badge` (tone ของ Badge เป็น severity ห้ามปน identity) |
| สถานะ                       | `StatusChip status="success"` เปิดใช้งาน / `"neutral"` ปิดอยู่         |                                                               |
| คิว                         | ชื่อคิว หรือ "ยังไม่เลือกคิว" สี `--dc-text-muted`                     |                                                               |
| เชื่อมกับ                   | Web Chat: origin แรก + "+N"; LINE: `botName` หรือ "ยังไม่ได้เชื่อมต่อ" | ต้องการ `allowedOrigins`/`botName` ใน response ของ list       |

เรียง: ตามลำดับชนิดใน registry แล้วตาม `displayName` (`localeCompare` ตาม locale ปัจจุบัน) ไม่มี action ท้ายแถว
เพราะมี action เดียวคือเปิด (ไม่มีลบในรอบนี้) ตาราง 500 แถว: หัวตารางติดบน เลื่อนในหน้า ไม่ทำ virtualization

4. การ์ด "การรับแชทของ Agent" ใต้ตาราง กว้างไม่เกินคอลัมน์หลักของหน้าตั้งค่า แสดงเมื่อมีชนิดแชทเปิดอย่างน้อยหนึ่งตัว
   (`GET /api/v1/chat/settings` ไม่ได้ 404): `TextField` ตัวเลข 1–10 + `Button` (variant ปกติ ไม่ใช่ primary เพื่อให้หน้ามี
   primary เดียวคือ "เพิ่มช่องทาง") "บันทึก" เปิดใช้เมื่อค่าเปลี่ยนเท่านั้น สำเร็จแสดง toast; Supervisor เห็นค่าแบบ disabled
   ไม่มีปุ่ม การ์ดนี้เป็นฟอร์มอิสระ โหลด/ล้มแยกจากตาราง

**icon:** ภาพ 24px (รายการ) และ 48px (รายละเอียด) มุม `--dc-radius-sm`, `object-fit: cover`, `alt=""` (ชื่ออยู่ติดกันแล้ว)
อ่าน icon ต้องมี bearer token จึง `fetch` เป็น blob แล้วใช้ object URL (revoke ตอน unmount) โหลดหลังตารางแสดงแล้ว
ระหว่างโหลดหรือโหลดไม่ได้ใช้ icon เริ่มต้น ไม่ทำให้แถวกระโดดเพราะขนาดคงที่
**icon เริ่มต้น (ไม่มี `hasIcon`):** ช่องสี่เหลี่ยมพื้น `--dc-channel-<type>-bg` ตัวอักษร `--dc-channel-<type>-fg`
แสดง `types.<slug>.mark` ("W", "L") ใช้ token identity ที่มีอยู่แล้วสำหรับทุกชนิดใน `ChannelType` รวม facebook/whatsapp/email

## 5. Picker "เพิ่มช่องทาง"

- ชนิดที่เปิดอยู่ **ตัวเดียว**: ปุ่มไปฟอร์มสร้างของชนิดนั้นทันที ไม่เปิด dialog
- ตั้งแต่ **สองตัว**: `Dialog` หัว "เพิ่มช่องทาง" รายการปุ่มหนึ่งปุ่มต่อชนิด (icon เริ่มต้น 32px + ชื่อ + คำอธิบายหนึ่งบรรทัด)
  กดแล้วปิด dialog และไปฟอร์มสร้างทันที ไม่มีขั้นยืนยัน; footer มี "ยกเลิก" อย่างเดียว
- ปุ่มตัวเลือกเป็น `Button` ของ ui-react ที่จัดเนื้อหาภายในด้วย CSS ของหน้า (layout เท่านั้น ใช้ token เดิม)

## 6. หน้ารายละเอียด/สร้าง ต่อชนิด

ใช้หน้าเดิม (`WebchatSettingsPage`, `LineSettingsPage`) เปลี่ยนจาก "หนึ่งต่อ tenant" เป็นรับ `id | null`

- บนสุด: ปุ่ม ghost "← ช่องทางลูกค้า" (กลับรายการ) แล้ว H1 = icon 24px + `displayName` + ชนิด (ข้อความ) + `StatusChip`
  หน้าสร้าง: H1 "เพิ่มช่องทาง Web Chat" / "เพิ่มช่องทาง LINE" ไม่มี chip
- **การ์ดใหม่ "ข้อมูลช่องทาง" เป็นการ์ดแรกของคอลัมน์หลัก** (ก่อน "การรับแชท"):
  - `TextField` "ชื่อช่องทาง" บังคับ, ตัด space หน้าหลัง, 1..60 ตัว, ตัวนับ "n / 60", hint บอกว่า Agent เห็นชื่อนี้
    หน้าสร้างเติมค่าเริ่มต้นว่าง (ไม่เดาชื่อ) focus อยู่ที่ H1 เมื่อเปิดหน้า (ตาม §8) ผู้ใช้กด Tab ไปช่องชื่อเอง; ถ้าบันทึกโดยไม่กรอกชื่อ focus ไปที่ช่องชื่อ
  - Icon (ไม่บังคับ): ภาพตัวอย่าง 48px + ปุ่ม "เลือกไฟล์"/"เปลี่ยน icon" + ghost "ลบ icon" (เมื่อมีภาพ) + hint ชนิดและขนาด
    ใช้ `FileTrigger` ของ react-aria-components ครอบ `Button` (accept `image/png,image/jpeg,image/webp`)
- **icon อยู่ใน draft และส่งพร้อมปุ่มบันทึกเดียว**: เลือกไฟล์ = ตรวจชนิด/ขนาดฝั่ง client แล้วแสดงภาพจาก object URL
  พร้อมข้อความ "{{file}} จะอัปโหลดเมื่อกดบันทึก"; "ลบ icon" = ตั้ง draft เป็นลบ; "ยกเลิก" คืนทั้งชื่อและ icon
  ลำดับตอนบันทึก: create/update ฟิลด์ก่อน → สำเร็จแล้วจึง upload/delete icon ด้วย id ที่ได้
- Web Chat: ลบ field "จำนวนแชทพร้อมกันต่อ Agent" ออกจากการ์ดการรับแชท แทนด้วย hint ที่มีลิงก์ไปหน้ารายการ
  `firstTime` ไม่พูดถึง capacity อีก
- LINE: การ์ด webhook ใช้ `webhookPath` ของ OA นั้น (ต่างกันต่อ id) ส่วนอื่นเหมือนเดิม
- คอลัมน์ขวา (สถานะ + ปุ่มบันทึก/ยกเลิก + บันทึกล่าสุด) เหมือนเดิม ปุ่มหลักหน้าสร้างคือ "บันทึกและสร้างช่องทาง"
- กลับรายการขณะมีการแก้ที่ยังไม่บันทึก: `Dialog` "ทิ้งการแก้ไขที่ยังไม่บันทึก?" ระบุชื่อช่องทาง ปุ่ม "ทิ้งการแก้ไข" / "แก้ต่อ"
  (ไม่ดัก Back ของ browser และไม่ดัก `beforeunload` ในรอบนี้)

## 7. State

| หน้า       | State                       | การแสดงผล                                                                                                                                      |
| ---------- | --------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| รายการ     | Loading                     | skeleton 3 แถวสูง 36px ในการ์ดตาราง; การ์ด capacity เป็น skeleton แยก                                                                          |
|            | Empty (Admin)               | การ์ดกลาง "ยังไม่มีช่องทางลูกค้า" + เหตุผล + ปุ่ม primary "เพิ่มช่องทาง" (ซ่อนปุ่มที่หัวหน้า เพื่อไม่ซ้ำ)                                      |
|            | Empty (Supervisor)          | ข้อความเดียวกัน ไม่มีปุ่ม + "Admin เป็นผู้เพิ่มช่องทาง"                                                                                        |
|            | Error ทั้งหมด               | banner critical "โหลดรายการช่องทางไม่สำเร็จ" + "ลองโหลดอีกครั้ง"; 401 ใช้ข้อความ session หมดอายุเดิม                                           |
|            | Partial                     | บางชนิดล้ม (ไม่ใช่ 404): banner attention "โหลดช่องทาง {{type}} ไม่สำเร็จ รายการอาจไม่ครบ" + ลองใหม่ ตารางแสดงที่เหลือ; capacity ล้มแยกในการ์ด |
|            | ไม่มีสิทธิ์                 | ทุกชนิด 403: การ์ด notice `forbidden` แบบหน้าเดิม                                                                                              |
|            | ปิดทั้งระบบ                 | ทุกชนิด 404 (เข้าด้วย URL ตรง): notice "ยังไม่มีช่องทางที่เปิดใช้ในระบบนี้"                                                                    |
|            | ข้อมูลยาว                   | ชื่อ 60 ตัว/EN ยาว: ellipsis + `title`; "เชื่อมกับ" ตัดเหมือนกัน; 500 แถวหัวติด                                                                |
| รายละเอียด | Loading / Error / 403 / 404 | ตามหน้าเดิม; 404 ของ id (ไม่ใช่ทั้งชนิด) = "ไม่พบช่องทางนี้" + ปุ่มกลับรายการ                                                                  |
|            | Saving                      | ปุ่มหลัก "กำลังบันทึก…" disabled, ปุ่ม icon disabled, field ยังแก้ได้ตามหน้าเดิม                                                               |
|            | Validation                  | error ใต้ field, focus field แรกตาม `FIELD_ORDER` ซึ่งมี `displayName` เป็นตัวแรก                                                              |
|            | Icon ผิด                    | ใต้ field icon: ชนิดผิด / เกิน 64 KB (บอกขนาดไฟล์) / server ปฏิเสธ magic bytes ("ไฟล์นี้ไม่ใช่รูป PNG, JPEG หรือ WebP") ไม่เปลี่ยนภาพเดิม      |
|            | Revision conflict           | banner เดิม + "ใช้ค่าล่าสุด" (โหลด id นั้นใหม่ คืน draft และ icon ที่ stage ไว้ทิ้ง)                                                           |
|            | Partial save                | ฟิลด์บันทึกแล้วแต่ icon ล้ม: banner attention "บันทึกช่องทางแล้ว แต่อัปโหลด icon ไม่สำเร็จ" + "ลองอัปโหลดอีกครั้ง" (ไฟล์ยังอยู่ใน draft)       |
|            | สำเร็จ                      | toast "บันทึก {{name}} แล้ว" / "สร้าง {{name}} แล้ว"                                                                                           |
|            | Supervisor                  | banner readOnly, ปุ่ม icon และปุ่มบันทึกไม่แสดง, ช่องชื่อ disabled                                                                             |

## 8. คีย์บอร์ดและ a11y

- รายการ: Tab → "เพิ่มช่องทาง" → ตาราง (ลูกศรขึ้นลง, Enter เปิด, ชื่อเป็นปุ่ม focus ได้) → ช่อง capacity → บันทึก
  focus ring ในแถวใช้ `--dc-focus-ring-inset` (ui-react `Table` ทำอยู่แล้ว)
- Picker: เปิดแล้ว focus ตัวเลือกแรก, Esc/ยกเลิกคืน focus ที่ปุ่ม "เพิ่มช่องทาง" (React Aria ทำให้)
- เข้าหน้ารายละเอียด/กลับรายการ: focus H1 (`tabIndex={-1}`) แบบ Journey; กลับรายการแล้ว focus ปุ่มชื่อของแถวที่เพิ่งเปิดถ้ามี
- หลังสร้างสำเร็จ: focus H1 ที่เป็นชื่อใหม่; dialog ทิ้งการแก้: focus "แก้ต่อ" เป็นค่าเริ่มต้น
- icon เป็น `alt=""`, ปุ่ม icon มี `aria-describedby` ไปที่ hint/error; การ์ด capacity เป็น `section` มีหัว `h2`
- สถานะใช้ข้อความใน chip เสมอ ไม่ใช้สีอย่างเดียว; icon เริ่มต้นเป็น `aria-hidden`

## 9. i18n

namespace ใหม่ `customer-channels` (ไฟล์ `apps/console/src/i18n/locales/{th,en}/customer-channels.json`)

| key                                                                       | th                                                                                                                 | en                                                                                                              |
| ------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------- |
| `title`                                                                   | ช่องทางลูกค้า                                                                                                      | Customer channels                                                                                               |
| `description`                                                             | ทุกช่องทางที่ลูกค้าติดต่อเข้ามาได้ แต่ละช่องทางมีชื่อ คิว และการตั้งค่าของตัวเอง                                   | Every channel customers can reach you on. Each has its own name, queue and settings.                            |
| `add`                                                                     | เพิ่มช่องทาง                                                                                                       | Add channel                                                                                                     |
| `count`                                                                   | {{count}} ช่องทาง                                                                                                  | {{count}} channel / {{count}} channels (plural)                                                                 |
| `columns.name/type/status/queue/target`                                   | ชื่อช่องทาง / ชนิด / สถานะ / คิว / เชื่อมกับ                                                                       | Name / Type / Status / Queue / Connected to                                                                     |
| `status.enabled` / `status.disabled`                                      | เปิดใช้งาน / ปิดอยู่                                                                                               | On / Off                                                                                                        |
| `noQueue`                                                                 | ยังไม่เลือกคิว                                                                                                     | No queue yet                                                                                                    |
| `target.origins`                                                          | {{first}} +{{more}}                                                                                                | {{first}} +{{more}}                                                                                             |
| `target.noOrigin` / `target.notConnected`                                 | ยังไม่มีโดเมน / ยังไม่ได้เชื่อมต่อ                                                                                 | No domains yet / Not connected                                                                                  |
| `empty.title`                                                             | ยังไม่มีช่องทางลูกค้า                                                                                              | No customer channels yet                                                                                        |
| `empty.body`                                                              | เพิ่ม Web Chat บนเว็บไซต์ หรือเชื่อม LINE Official Account เพื่อให้ลูกค้าแชทกับ Agent ได้                          | Add Web Chat to a website or connect a LINE Official Account so customers can chat with Agents.                 |
| `empty.supervisor`                                                        | Admin เป็นผู้เพิ่มช่องทาง                                                                                          | An Admin adds channels.                                                                                         |
| `loadFailed` / `retryLoad`                                                | โหลดรายการช่องทางไม่สำเร็จ / ลองโหลดอีกครั้ง                                                                       | Couldn't load channels / Try again                                                                              |
| `partial`                                                                 | โหลดช่องทาง {{type}} ไม่สำเร็จ รายการด้านล่างอาจไม่ครบ                                                             | Couldn't load {{type}} channels. The list may be incomplete.                                                    |
| `noneEnabled.title` / `.body`                                             | ยังไม่มีช่องทางที่เปิดใช้ในระบบนี้ / ติดต่อผู้ดูแลแพลตฟอร์มเพื่อเปิดใช้                                            | No channel types are enabled here / Contact your platform operator.                                             |
| `picker.title` / `picker.sub` / `picker.cancel`                           | เพิ่มช่องทาง / เลือกชนิดช่องทางที่จะเพิ่ม / ยกเลิก                                                                 | Add channel / Choose the type of channel / Cancel                                                               |
| `types.webchat.label/description/mark`                                    | Web Chat / ปุ่มแชทบนเว็บไซต์ หนึ่ง widget ต่อหนึ่งเว็บไซต์หรือกลุ่มโดเมน / W                                       | Web Chat / A chat button for a website. One widget per site or group of domains. / W                            |
| `types.line.label/description/mark`                                       | LINE / เชื่อม LINE Official Account หนึ่งบัญชีต่อหนึ่งช่องทาง / L                                                  | LINE / Connect one LINE Official Account per channel. / L                                                       |
| `capacity.title`                                                          | การรับแชทของ Agent                                                                                                 | Agent chat capacity                                                                                             |
| `capacity.sub`                                                            | ใช้ร่วมทุกช่องทางแชท Agent ที่ถือแชทครบจำนวนนี้จะไม่ได้รับแชทใหม่                                                  | Shared by all chat channels. Agents at this limit get no new chats.                                             |
| `capacity.label` / `capacity.hint`                                        | จำนวนแชทพร้อมกันต่อ Agent / 1–10 ห้อง ใช้กับแชทใหม่ ห้องที่ถืออยู่ไม่ถูกตัด                                        | Chats per Agent at once / 1–10. Applies to new chats; current chats are kept.                                   |
| `capacity.range` / `capacity.save` / `capacity.saved` / `capacity.failed` | ใส่ตัวเลข 1–10 / บันทึก / บันทึกจำนวนแชทต่อ Agent แล้ว / บันทึกไม่สำเร็จ ลองอีกครั้ง                               | Enter a number from 1 to 10 / Save / Chat capacity saved / Couldn't save. Try again.                            |
| `identity.title` / `identity.sub`                                         | ข้อมูลช่องทาง / ชื่อและ icon ใช้ใน Console และบอก Agent ว่าลูกค้าเข้ามาจากช่องทางไหน                               | Channel details / The name and icon appear in the Console and tell Agents where a chat came from.               |
| `identity.name` / `identity.nameHint`                                     | ชื่อช่องทาง / เช่น ชื่อเว็บไซต์หรือแบรนด์ Agent เห็นชื่อนี้ในห้องแชท                                               | Channel name / For example the site or brand name. Agents see it in the chat.                                   |
| `identity.nameRequired` / `identity.nameTooLong`                          | ใส่ชื่อช่องทาง / ชื่อยาวได้ไม่เกิน 60 ตัวอักษร                                                                     | Enter a channel name / Use 60 characters or fewer                                                               |
| `identity.icon` / `identity.optional`                                     | Icon / ไม่บังคับ                                                                                                   | Icon / Optional                                                                                                 |
| `identity.iconChoose` / `iconChange` / `iconRemove`                       | เลือกไฟล์ / เปลี่ยน icon / ลบ icon                                                                                 | Choose file / Change icon / Remove icon                                                                         |
| `identity.iconHint`                                                       | PNG, JPEG หรือ WebP ไม่เกิน 64 KB ภาพจัตุรัสแสดงได้ดีที่สุด                                                        | PNG, JPEG or WebP up to 64 KB. Square images look best.                                                         |
| `identity.iconStaged`                                                     | {{file}} จะอัปโหลดเมื่อกดบันทึก                                                                                    | {{file}} will upload when you save                                                                              |
| `identity.iconType` / `iconSize` / `iconRejected`                         | ไฟล์ต้องเป็น PNG, JPEG หรือ WebP / ไฟล์ใหญ่เกิน 64 KB (ไฟล์นี้ {{size}} KB) / ไฟล์นี้ไม่ใช่รูป PNG, JPEG หรือ WebP | Use a PNG, JPEG or WebP file / The file is over 64 KB ({{size}} KB) / This file isn't a PNG, JPEG or WebP image |
| `identity.iconPartial` / `iconRetry`                                      | บันทึกช่องทางแล้ว แต่อัปโหลด icon ไม่สำเร็จ / ลองอัปโหลดอีกครั้ง                                                   | Channel saved, but the icon didn't upload / Try uploading again                                                 |
| `detail.back` / `detail.newTitle` / `detail.create`                       | ช่องทางลูกค้า / เพิ่มช่องทาง {{type}} / บันทึกและสร้างช่องทาง                                                      | Customer channels / Add {{type}} channel / Save and create channel                                              |
| `detail.notFound` / `detail.saved` / `detail.created`                     | ไม่พบช่องทางนี้ ลิงก์อาจไม่ถูกต้อง / บันทึก {{name}} แล้ว / สร้าง {{name}} แล้ว                                    | Channel not found. The link may be wrong. / {{name}} saved / {{name}} created                                   |
| `discard.title` / `discard.body` / `discard.confirm` / `discard.keep`     | ทิ้งการแก้ไขที่ยังไม่บันทึก? / การแก้ไขของ {{name}} จะหายไป / ทิ้งการแก้ไข / แก้ต่อ                                | Discard unsaved changes? / Your changes to {{name}} will be lost. / Discard / Keep editing                      |

แก้ของเดิม: `common.navigation.apps.customerChannels` = "ช่องทางทั้งหมด" / "All channels" (ลบ `webchatSettings`,
`lineSettings`); `common.pages.customerChannels.{title,detail}` แทน `pages.webchat`/`pages.line`;
`webchat.routing.capacityHint`/`capacity` ลบ, เพิ่ม `webchat.routing.capacityMoved` = "จำนวนแชทพร้อมกันต่อ Agent ตั้งที่หน้าช่องทางลูกค้า ใช้ร่วมทุกช่องทาง" / "Set chats per Agent on the Customer channels page; it applies to every channel";
`webchat.firstTime` ตัด `{{capacity}}` ออก; `state.toggle` ทั้งสองชนิดเป็น "เปิดใช้งานช่องทางนี้" / "Turn this channel on"

## 10. คำถามที่ต้องตัดสิน (เรียงตามผลกระทบ, mockup ใช้ตัวเลือก ★ แล้ว)

1. **เมนู** ก. ★ รวมเป็นเมนูเดียว "ช่องทางทั้งหมด" ใต้หัว "ช่องทางลูกค้า" ข. คงเมนูแยกต่อชนิดเป็นหน้ารายการกรองชนิด
   (ข. ทำให้ไม่มีที่ของการ์ด capacity และเมนูยาวขึ้นเมื่อมี Facebook/WhatsApp)
2. **ที่ของจำนวนแชทต่อ Agent** ก. ★ การ์ดใต้ตารางในหน้าช่องทาง ข. หน้า "ตั้งค่าองค์กร" (`core-settings`)
   ค. การ์ดในหน้ารายละเอียดทุก Web Chat/LINE (ค่าเดียวกันแต่แก้ได้หลายที่ สับสน)
3. **การอัปโหลด icon** ก. ★ อยู่ใน draft ส่งหลังบันทึกฟิลด์สำเร็จ (ปุ่มหลักปุ่มเดียว, มี partial state)
   ข. อัปโหลดทันทีที่เลือกไฟล์ (หน้าสร้างทำไม่ได้จนกว่าจะบันทึก, ผู้ใช้ไม่รู้ว่า "ยกเลิก" ไม่คืน icon)
4. **ชนิดที่ flag ปิด** ก. ★ ไม่แสดงเลยทั้งในตารางและ picker ข. แสดงใน picker แบบ disabled พร้อมเหตุผล
   (ข. เป็นการ "เกินลายเส้น" และ Admin ทำอะไรต่อไม่ได้)
5. **icon เริ่มต้น** ก. ★ ช่องสี identity ของชนิด + ตัวอักษรของชนิด ("W"/"L") ข. ตัวอักษรแรกของชื่อช่องทาง
   ค. ไม่มี icon (คอลัมน์ไม่ตรงแนวเมื่อบางแถวมี icon)
6. **`FileTrigger`** ก. ★ re-export `FileTrigger` จาก `ui-react` (ไม่มีหน้าตาใหม่, ใช้ซ้ำได้ใน Workspace)
   ข. import ตรงจาก react-aria-components ใน Console
7. **ชื่อช่องทางซ้ำ** ก. ★ อนุญาต (backend ไม่บังคับ, คอลัมน์ "เชื่อมกับ" แยกให้) ข. เตือนใต้ field ถ้าซ้ำในชนิดเดียวกัน
8. **ป้ายเมนู** ก. ★ "ช่องทางทั้งหมด" / "All channels" ข. "ช่องทางลูกค้า" ซ้ำกับหัว section
9. **ข้อมูลที่ list ต้องส่ง** ก. ★ list ของแต่ละชนิดส่ง `allowedOrigins` (webchat) และ `botName` (LINE) พร้อม `queueName`
   เพื่อไม่ต้องเรียก read ต่อแถว ข. ตัดคอลัมน์ "เชื่อมกับ" (แยกสอง widget ชื่อคล้ายกันไม่ได้)

Screenshot ที่ 1440/1280 ยังไม่ได้ถ่าย: preview pane เปิดไฟล์นอกโฟลเดอร์หลักเป็น static snapshot ที่ไม่โหลด
`../assets/app.css` Lead ถ่ายจาก launch config `mockups` (พอร์ต 8090) หลังไฟล์เข้า branch หรือถ่ายจากหน้าจริงตอน PR
