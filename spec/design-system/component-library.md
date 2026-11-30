# 공통 컴포넌트

`apps/web/src/components/ui`에서 가져옵니다. 아래 미리보기는 앱과 같은 컴포넌트·스타일을 사용합니다.

## 버튼

`Button`은 `secondary`·`primary`·`ghost`·`accent`, `m`·`l` 크기, 아이콘, 표준 버튼 속성과 `ref`를 지원합니다. 최소 높이는 40px이며 `l`은 48px입니다. 폼에서는 `type`을 지정하고 저장 중에는 `disabled`·`aria-busy`를 사용합니다. 아이콘은 `icon`으로 넘기며, 문구 안에 넣은 아이콘도 문구와 같은 줄에 맞춥니다.

`ButtonLink`는 앱 내부 경로로 이동합니다. `IconButton`에는 이름을 알리는 `label`이 필요합니다. 값 선택에는 `SegmentedControl`을 사용합니다.

내 목록처럼 요청이 끝날 때까지 다시 누를 수 없는 토글은 요청 중 `aria-disabled`로 포커스를 유지하고 클릭 핸들러에서 중복 제출을 막습니다. 비활성 버튼과 같은 불투명도로 표시합니다.

```tsx
import { Button, IconButton } from '../../components/ui';
<Button type="submit" variant="primary" disabled={saving} aria-busy={saving}>저장</Button>
```

```preview
buttons
```

## 선택 버튼

`SegmentedControl<T extends string>`은 `value`, `options(value/label)`, `onChange`, `label`과 선택적 `disabled`·`className`을 받습니다. 방향키·Home·End로 선택과 포커스를 함께 옮깁니다. 오른쪽부터 읽는 화면에서는 좌우 방향을 바꿉니다. 잘못된 값에는 선택 배경을 표시하지 않으며, 모션 감소 설정에서는 배경을 즉시 옮깁니다.

```tsx
<SegmentedControl label="목록 정렬" value={sort}
  options={[{ value: 'popular', label: '인기' }, { value: 'latest', label: '최신' }]}
  onChange={setSort} />
```

```preview
segmented
```

## 입력

일반 입력은 `label.field`와 `input.input`으로 구성합니다. 이름·형식·자동 완성·필수 여부를 지정하고, 오류는 `aria-invalid`와 연결된 설명으로 알립니다.

`PasswordInput`은 표준 입력 속성과 `revealLabel`을 받습니다. 표시 버튼의 상태는 `aria-pressed`에 반영되며, `disabled`는 입력과 버튼 모두에 적용됩니다. 비밀번호 저장·전송은 기능 화면이 담당합니다.

```preview
fields
```

## 숫자 조절

`NumberStepper`는 `value`, `onChange(value, { clamped })`, `min`, `max`, `label`과 선택적 `step`·`unit`·`disabled`·`invalid`·`aria-describedby`를 받습니다. 정수만 다루며 리모컨·터치에서는 −·+ 버튼으로, 키보드에서는 직접 입력과 위·아래 방향키·Page Up·Page Down·Home·End로 바꿉니다.

입력은 Enter나 포커스를 옮길 때 반영하고 Escape로 되돌립니다. 범위를 벗어난 값은 가장 가까운 값으로 맞추고 `clamped`로 알리므로 기능 화면이 안내 문구를 보여 줍니다. 끝값에서도 버튼의 포커스를 유지하도록 `aria-disabled`를 사용합니다. 숫자 칸은 보이는 자릿수만큼만 넓어져 숫자와 단위가 함께 가운데에 놓입니다. 저장과 오류 표시는 기능 화면이 담당합니다.

```tsx
<NumberStepper label="다음 화 안내 시점" unit="초" min={0} max={600} step={10}
  value={seconds} onChange={value => setSeconds(value)} />
```

```preview
number-stepper
```

## 드롭다운

`Select`는 `options(value/label)`, `value`, `onChange`, 표준 버튼 속성을 받습니다. `multiple=true`에서는 값과 변경 결과가 문자열 배열입니다. `aria-label` 또는 `aria-labelledby`로 이름을 연결합니다.

단일 선택은 선택 후 닫히고 다중 선택은 열린 채 변경됩니다. Tab·Escape로 닫고 방향키·Home·End·Enter·Space와 글자 검색을 지원합니다. 선택 후 포커스는 열기 버튼으로 돌아옵니다. TV 리모컨에서는 닫힌 버튼에서 방향키로 다른 조작 요소에 이동하고 확인 키로 목록을 엽니다. 열린 목록에서 위·아래로 항목을 고르고 뒤로 키로 목록을 닫습니다.

최소 높이는 40px입니다. 긴 값은 버튼에서 말줄임하고 목록에서는 줄바꿈합니다. 목록은 화면 안에 배치하고 내부 스크롤을 사용합니다. Popover를 지원하지 않는 브라우저에서는 기본 `select`를 사용합니다. 비활성화된 다중 선택은 읽기만 가능합니다.

```preview
select
```

## 작은 메뉴

카드나 목록 행의 ‘…’에는 `ActionMenu`를 사용합니다. `label`(버튼 이름), `menuLabel`, `open`, `onOpen`, `onClose`, `icon`을 받으며 항목은 `ActionMenuItem`·`ActionMenuLink`, 범위 이름은 `ActionMenuLabel`, 실패 안내는 `ActionMenuNote`로 둡니다. 화면을 덮는 창 대신 누른 버튼 바로 아래에 오른쪽을 맞춰 열고, 아래 공간이 부족하면 위로 엽니다. 짧은 화면에서는 남은 공간 안에서 메뉴 안을 스크롤하며, 열린 동안 오류처럼 내용이 늘어도 다시 맞춥니다.

열리면 첫 항목에 포커스를 두고 위·아래·Home·End로 이동합니다. Escape·Tab·리모컨 뒤로 키·바깥 누르기로 닫으면 버튼으로 돌아갑니다. 버튼이 스크롤로 화면이나 가로 목록 밖으로 나가면 닫습니다. 요청 중인 항목은 `aria-disabled`로 포커스를 유지하고 중복 입력을 막으며, 실패하면 메뉴를 열어 둔 채 같은 항목에서 다시 시도합니다. 항목에서 연 확인 모달은 메뉴 위에 놓이고 리모컨 방향키도 확인 모달이 받습니다. Popover를 지원하지 않는 브라우저에서는 문서 끝에 고정 위치로 엽니다.

```preview
action-menu
```

## 토글과 체크박스

`Toggle`은 `checked`, `onChange`, `label`, `disabled`를 받으며 Space·Enter로 바꿉니다. 설명이 있는 스위치는 `aria-describedby`로 설명을 연결할 수 있습니다. 다중 목록은 기본 `input type=checkbox`를 사용합니다. 체크 모양과 색상으로 상태를 알리고, 작은 체크박스도 넓은 `label` 영역에서 누를 수 있게 합니다.

시청 기록처럼 저장 응답을 기다리는 스위치는 `aria-disabled`로 중복 입력을 막고 포커스를 유지합니다. 응답을 받은 뒤 같은 자리에서 다시 조작할 수 있습니다. 확인 창에서도 요청을 보낸 버튼은 포커스를 유지해 실패 시 같은 버튼에서 다시 시도할 수 있습니다.

```preview
toggle
```

## 확인 모달

`ConfirmDialog`은 `title`, `children`, `onClose`와 선택적 `onConfirm`, `confirmLabel`, `busy`, `confirmDisabled`, `className`을 받습니다. 기본 `dialog`로 포커스를 제한하고 취소에 처음 포커스를 둡니다. 닫히면 열었던 요소로 돌아갑니다.

`busy` 동안 확인·취소·바깥 클릭·Escape를 막습니다. 실제 요청과 오류 처리는 기능 화면이 담당하며, 확인 동작이 없으면 닫기만 표시합니다.

```preview
confirmation
```

## 로딩과 빈 화면

- `Spinner(size)`는 로딩 상태 이름을 제공합니다.
- `Skeleton(className/style)`은 장식용 로딩 영역입니다.
- `ProgressBar(ratio)`는 진행 표시이며 작업 이름·수치는 호출자가 제공합니다.
- `EmptyState(icon/title/body/action)`는 빈 결과와 다음 동작을 보여 줍니다.
- `ScrollLoader(hasMore/loading/failed/onLoad)`는 추가 목록을 불러오며 실패 후 반복 요청하지 않습니다.

```preview
feedback
```
