# @d-contact/ui-react

component layer ร่วมของ `apps/console` และ `apps/workspace` — ดู [ADR-028](../../docs/adr/028-frontend-component-layer.md)
(D1.10 [#449](https://github.com/Kitti-Nualsalee/dcontact/issues/449))

Platform Console จะใช้ base components ชุดเดียวกันตาม [#605](https://github.com/Kitti-Nualsalee/dcontact/issues/605)
และภาคผนวก ADR-028 โดยคง shell, navigation และ platform OIDC แยกจาก tenant;
ไม่ใช้ tenant AppShell/Navigation API หรือ flag `ui.shell.v2` การย้ายหน้าจอติดตามใน implementation tickets ของ #605

- React Aria Components รับผิดชอบ keyboard, focus และ ARIA
- CSS Modules อ้าง `var(--dc-*)` จาก `@d-contact/ui/tokens.css` เท่านั้น (stylelint บังคับ)
- ข้อความของ component อยู่ใน namespace `ui` ของ react-i18next

| กลุ่ม  | component                                                                                                                                                                                                     |
| ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| ฟอร์ม  | `Button`, `TextField`, `SearchField`, `Select`, `Checkbox`, `Switch`                                                                                                                                          |
| แสดงผล | `Table` (+ `TableHeader`, `Column`, `TableBody`, `Row`, `Cell`), `Badge`, `StatusChip`, `Tabs` (+ `TabList`, `Tab`, `TabPanel`), `Dialog` (+ `DialogTrigger`), `ToastRegion` / `toastQueue`, `ChatTranscript` |
| Shell  | `AppShell`, `Rail`, `AppLauncher`, `SubNav` — มาใน D1.13 (#452)                                                                                                                                               |

## ใช้ในแอป

```ts
// entry ของแอป — token โหลดครั้งเดียว
import '@d-contact/ui/tokens.css';
```

```ts
// resources ของ i18n (D1.11) ต้องรวม namespace `ui`
import { uiResources } from '@d-contact/ui-react';
const resources = {
  th: { ...uiResources.th, common: commonTh },
  en: { ...uiResources.en, common: commonEn },
};
```

```tsx
import { Button, Dialog, DialogTrigger, toastQueue, ToastRegion } from '@d-contact/ui-react';

<DialogTrigger>
  <Button>{t('journeys.publish.open')}</Button>
  <Dialog
    title={t('journeys.publish.title')}
    footer={(close) => <Button onPress={close}>…</Button>}
  >
    …
  </Dialog>
</DialogTrigger>;

toastQueue.add({ title: t('journeys.saved'), tone: 'success' }, { timeout: 5000 });
// วาง <ToastRegion /> หนึ่งครั้งที่ root ของแอป
```

ข้อความของงาน (label, ปุ่ม) ส่งเข้ามาทาง props จาก catalog ของแอปเสมอ — ห้าม hardcode

## Shell ของ Console/Workspace (D1.13)

```tsx
const nav = useShellNavigation({ apiBaseUrl, accessToken, currentHost: 'console', hostOrigins, tenantAlias, translate: t });
if (nav.status === 'legacy') return <LegacyPage />; // flag ปิด หรือ API ล้มเหลว
if (nav.status === 'loading') return <Loading />;   // ตัดสินก่อน mount หน้า — ห้ามสลับกลางคัน
return <ShellFrame {...nav} onTogglePin={nav.togglePin} currentAppId="journeys" … >{page}</ShellFrame>;
```

- รายการแอปมาจาก `GET /api/v1/me/navigation` (server คัดตาม role/plan แล้ว) — shell ไม่ซ่อนหรือเดาสิทธิ์เอง
- flag `ui.shell.v2` (`features.shellV2`) ตัดสินครั้งเดียวต่อการโหลดหน้า เพราะ Workspace ที่ remount จะตัดสาย/WS
- ลิงก์ข้าม host app เปิดแท็บใหม่ด้วย path จาก registry + tenant alias เท่านั้น (ห้าม PII ใน URL)
- แอปโหลด `@d-contact/ui/tokens.css` แบบ dynamic เฉพาะตอนเปิด shell — หน้าเดิมตอนปิด flag จึงไม่เปลี่ยน
- preview: `?view=shell` (Navigation API จำลอง)

## คำสั่ง

```bash
pnpm --filter @d-contact/ui-react dev        # preview page http://localhost:5190 (?lang=en)
pnpm --filter @d-contact/ui-react build      # dist/ (JS + d.ts + CSS Modules) + build preview
pnpm --filter @d-contact/ui-react test       # stylelint + typecheck
pnpm --filter @d-contact/ui-react test:e2e   # axe TH/EN + keyboard ของทุก component (Playwright)
```

`dist/` ส่ง CSS Modules แบบยังไม่ bundle ให้ Vite ของแอปประมวลผลเอง — ต้อง `build` ก่อนแอปที่ใช้จะ typecheck ได้

## แถบเหนือเนื้อหา `LiveCallStrip` (#1158, #1184)

`LiveCallStrip` คือแถบเต็มความกว้างเหนือเนื้อหา ส่งผ่าน prop `liveStrip` ของ `ShellFrame` (หรือ `banner` ของ `AppShell`)
แถบอยู่นอก `<main>` ที่เลื่อนได้ จึงไม่เลื่อนหายไปกับหน้ายาว

- `tone="live"` (ค่าเริ่มต้น): มีงานสดอยู่ระหว่างผู้ใช้เปิดหน้าอื่น พร้อมปุ่มกลับไปที่งาน
- `tone="info"`: แจ้งสถานะใหม่ที่ไม่เร่งด่วน เช่น มีเวอร์ชันใหม่ ไม่มี icon
- `tone="attention"`: เรื่องที่มีกำหนดเวลา เช่น การเข้าสู่ระบบใกล้หมดอายุ (#1187)

`info` และ `attention` ประกาศข้อความด้วย `role="status"` โดยปุ่มอยู่นอก region นั้น ระหว่างทำงานส่ง `busy` ปุ่มยังถือ focus แต่กดไม่มีผล
เมื่อแถบหายไปขณะมี focus อยู่ในแถบ focus จะย้ายไปที่ `<main>`

ดูตัวอย่างในหน้า preview: `pnpm --filter @d-contact/ui-react dev` แล้วเปิด `/?view=shell&strip=live` หรือ `&strip=info`

## ค้นหาเมนูและปุ่มประวัติหน้า (#1187)

ส่ง `menuSearch` ให้ `ShellFrame` เพื่อแสดงปุ่มค้นหาเมนู (⌘K / Ctrl K) และปุ่มย้อนกลับ/ไปข้างหน้า สร้างรายการด้วย `menuSearchItems(areas)`
`MenuSearch` ใช้ overlay ของตัวเองแทน `Dialog` เพราะหัวของหน้าต่างคือช่องพิมพ์ ไม่มีหัวเรื่องและปุ่มปิด
`HistoryButtons` เดินเฉพาะหน้าใน document เดียวกัน และไม่แสดงเมื่อ browser ไม่มี Navigation API

## Shell บนจอแคบ (#861)

ที่ viewport ไม่เกิน 768px `AppShell` เก็บ rail และ SubNav ไว้ในเมนูนำทางแบบ nonmodal
เปิดด้วยปุ่มบนแถบบน ปิดด้วยปุ่มปิด, Escape หรือเลือกลิงก์ตามปกติ และคืน focus ไปปุ่มเปิด
launcher จัดการ Escape ของตนก่อนเมนูนำทาง เมื่อข้าม breakpoint จะย้าย focus ออกจาก control ที่ถูกซ่อน
navigation และเนื้อหาหน้ายังคง DOM เดิม ไม่ remount งานสดของ Workspace และไม่เปลี่ยน registry/สิทธิ์
TopBar ย่อข้อความและรองรับส่วน actions บนพื้นที่แคบ โดยยังมีชื่อที่เข้าถึงได้สำหรับ control

Platform Console คง header ของตนเองตาม boundary เดิม ตรวจ responsive แยกจาก shared shell
browser regression ครอบคลุม 390/768/desktop ทั้ง TH/EN พร้อม axe, keyboard และการคง DOM

`ChatTranscript`: ข้อความที่ใส่ `placeholder: true` คือข้อความแทนเนื้อหาที่หน้าจอแสดงไม่ได้ (เช่น สติกเกอร์หรือรูปจาก LINE) แสดงเป็นกรอบเส้นประสีรอง ไม่ใช้ตัวเอียงเพราะฟอนต์ไทยไม่มีตัวเอียงจริง
