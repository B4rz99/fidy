import type { JSX } from "react";
import Svg, { Path } from "react-native-svg";
import { decorative } from "./decorative";

const hugeiconsStroke = 1.5;

const hugeiconsViewBox = "0 0 24 24";

type IconProps = Readonly<{ size: number; color: string }>;

const OutlineIcon = ({
  paths,
  size,
  color,
}: Readonly<IconProps & { paths: ReadonlyArray<string> }>): JSX.Element => (
  <Svg width={size} height={size} viewBox={hugeiconsViewBox} fill="none" {...decorative}>
    {paths.map((path) => (
      <Path
        key={path}
        d={path}
        stroke={color}
        strokeWidth={hugeiconsStroke}
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    ))}
  </Svg>
);

const tick02 = ["M5 14L8.5 17.5L19 6.5"];

const faceId = [
  "M2.5 8.18677C2.60406 6.08705 2.91537 4.77792 3.84664 3.84664C4.77792 2.91537 6.08705 2.60406 8.18677 2.5M21.5 8.18677C21.3959 6.08705 21.0846 4.77792 20.1534 3.84664C19.2221 2.91537 17.9129 2.60406 15.8132 2.5M15.8132 21.5C17.9129 21.3959 19.2221 21.0846 20.1534 20.1534C21.0846 19.2221 21.3959 17.9129 21.5 15.8132M8.18676 21.5C6.08705 21.3959 4.77792 21.0846 3.84664 20.1534C2.91537 19.2221 2.60406 17.9129 2.5 15.8132",
  "M17.5 17L17.2978 16.1511C17.1307 15.4497 16.5989 14.8925 15.9061 14.6929L13.5 13.9994L13.4997 12.5318C14.3964 11.9266 14.9997 10.7955 14.9997 9.5C14.9997 7.567 13.6565 6 11.9997 6C10.3428 6 8.99966 7.567 8.99966 9.5C8.99966 10.7955 9.60296 11.9266 10.4997 12.5318L10.5 13.9994L8.10885 14.6994C7.43747 14.896 6.91757 15.429 6.73787 16.1051L6.5 17",
];

const fingerPrint = [
  "M7.42857 3.36201C11.3996 0.664089 17.136 2.12432 19.2301 6.41803M10.8571 21.9236C15.5839 22.5822 20 18.8952 20 14.2103V10.3333M7.42857 20.6058C5.35602 19.1977 4 16.8583 4 14.2103V9.75757C4 8.57285 4.27144 7.44988 4.75704 6.44444",
  "M16 13.8C16 16.1196 14.2091 18 12 18C9.79086 18 8 16.1196 8 13.8V10.2C8 9.55584 8.13811 8.94555 8.38493 8.4M12 6C14.2091 6 16 7.8804 16 10.2",
  "M12 10.5L12 13.5",
];

const userCircle = [
  "M18.4984 19.1511C17.3377 17.4018 15.2947 16.2009 12.9313 16.0569L11.9984 16C11.6652 16.0083 11.3547 16.0194 11.0617 16.0325C8.71722 16.1376 6.66598 17.3796 5.5 19.1511",
  "M14.9961 10C14.9961 11.6569 13.6529 13 11.9961 13C10.3392 13 8.99609 11.6569 8.99609 10C8.99609 8.34315 10.3392 7 11.9961 7C13.6529 7 14.9961 8.34315 14.9961 10Z",
  "M22 12C22 17.5228 17.5228 22 12 22C6.47715 22 2 17.5228 2 12C2 6.47715 6.47715 2 12 2C17.5228 2 22 6.47715 22 12Z",
];

const arrowLeft01 = ["M15 6C15 6 9.00001 10.4189 9 12C8.99999 13.5812 15 18 15 18"];

const arrowRight01 = ["M9.00005 6C9.00005 6 15 10.4189 15 12C15 13.5812 9 18 9 18"];

const arrowUp = ["M12 19V5M6 11L12 5L18 11"];

const arrowDown = ["M12 5V19M6 13L12 19L18 13"];

const bell = ["M6 17V11A6 6 0 0 1 18 11V17L20 19H4Z", "M10 21.5H14"];

const mail = ["M3 6H21V18H3ZM3 7L12 13L21 7"];

const shield = ["M12 3L19 6V11C19 16 16 19.5 12 21C8 19.5 5 16 5 11V6ZM9 12L11.2 14.2L15 10"];

const logout = ["M14 4H5V20H14M10 12H21M17 8L21 12L17 16"];

const user = [
  "M12 12A4 4 0 1 0 12 4A4 4 0 0 0 12 12ZM4.5 20C5.5 16.5 8.5 15 12 15S18.5 16.5 19.5 20",
];

const pencil = ["M4 20L5 15.5L16 4.5L19.5 8L8.5 19ZM14 6.5L17.5 10"];

const plusSignCircle = ["M12 8V16M16 12H8", "M2 12A10 10 0 1 0 22 12A10 10 0 1 0 2 12Z"];

const backspace = [
  "M9 5H19C20.1 5 21 5.9 21 7V17C21 18.1 20.1 19 19 19H9L3 12L9 5ZM12 9.5L17 14.5M17 9.5L12 14.5",
];

const search01 = [
  "M17 17L21 21",
  "M19 11C19 6.58172 15.4183 3 11 3C6.58172 3 3 6.58172 3 11C3 15.4183 6.58172 19 11 19C15.4183 19 19 15.4183 19 11Z",
];

const filterHorizontal = [
  "M3 7H6",
  "M3 17H9",
  "M18 17L21 17",
  "M15 7L21 7",
  "M6 7C6 6.06812 6 5.60218 6.15224 5.23463C6.35523 4.74458 6.74458 4.35523 7.23463 4.15224C7.60218 4 8.06812 4 9 4C9.93188 4 10.3978 4 10.7654 4.15224C11.2554 4.35523 11.6448 4.74458 11.8478 5.23463C12 5.60218 12 6.06812 12 7C12 7.93188 12 8.39782 11.8478 8.76537C11.6448 9.25542 11.2554 9.64477 10.7654 9.84776C10.3978 10 9.93188 10 9 10C8.06812 10 7.60218 10 7.23463 9.84776C6.74458 9.64477 6.35523 9.25542 6.15224 8.76537C6 8.39782 6 7.93188 6 7Z",
  "M12 17C12 16.0681 12 15.6022 12.1522 15.2346C12.3552 14.7446 12.7446 14.3552 13.2346 14.1522C13.6022 14 14.0681 14 15 14C15.9319 14 16.3978 14 16.7654 14.1522C17.2554 14.3552 17.6448 14.7446 17.8478 15.2346C18 15.6022 18 16.0681 18 17C18 17.9319 18 18.3978 17.8478 18.7654C17.6448 19.2554 17.2554 19.6448 16.7654 19.8478C16.3978 20 15.9319 20 15 20C14.0681 20 13.6022 20 13.2346 19.8478C12.7446 19.6448 12.3552 19.2554 12.1522 18.7654C12 18.3978 12 17.9319 12 17Z",
];

const delete02 = [
  "M18.8516 16.3743L19.5 6H4.5L5.14839 16.3743C5.315 19.0401 5.39831 20.373 6.26426 21.1865C7.13021 22 8.46571 22 11.1367 22H12.8633C15.5343 22 16.8698 22 17.7357 21.1865C18.6017 20.373 18.685 19.0401 18.8516 16.3743Z",
  "M16 6H21M16 6L15.3778 4.34082C15.0007 3.33524 14.8122 2.83245 14.4402 2.50292C14.3213 2.39765 14.1904 2.3069 14.0501 2.2326C13.6109 2 13.074 2 12 2C10.926 2 10.3891 2 9.9499 2.2326C9.8096 2.3069 9.67865 2.39765 9.55982 2.50292C9.18783 2.83245 8.99928 3.33524 8.62219 4.34082L8 6M16 6H8M3 6H8",
  "M9.5 11V17M14.5 11V17",
];

const cancel01 = ["M18.9991 19L5 5.00098", "M19 5L5.00092 18.999"];

const file02 = [
  "M8 17H16",
  "M8 13H12",
  "M13 2.5V3C13 5.82843 13 7.24264 13.8787 8.12132C14.7574 9 16.1716 9 19 9H19.5M20 10.6569V14C20 17.7712 20 19.6569 18.8284 20.8284C17.6569 22 15.7712 22 12 22C8.22876 22 6.34315 22 5.17157 20.8284C4 19.6569 4 17.7712 4 14V9.45584C4 6.21082 4 4.58831 4.88607 3.48933C5.06508 3.26731 5.26731 3.06508 5.48933 2.88607C6.58831 2 8.21082 2 11.4558 2C12.1614 2 12.5141 2 12.8372 2.11401C12.9044 2.13772 12.9702 2.165 13.0345 2.19575C13.3436 2.34355 13.593 2.593 14.0919 3.09188L18.8284 7.82843C19.4065 8.40649 19.6955 8.69552 19.8478 9.06306C20 9.4306 20 9.83935 20 10.6569Z",
];

const camera01 = [
  "M12.6974 3.5H11.303C10.5884 3.5 10.2311 3.5 9.91067 3.612C9.71499 3.68039 9.53113 3.77879 9.36568 3.90367C9.09474 4.10816 8.89655 4.40544 8.50018 5L8.50017 5.00001C8.29717 5.30453 7.99794 5.75337 7.87867 5.87871C7.58314 6.18927 7.19563 6.39666 6.77329 6.47029C6.60284 6.5 6.41985 6.5 6.05387 6.5C5.07379 6.5 4.58376 6.5 4.18307 6.61342C3.18074 6.89716 2.39734 7.68055 2.1136 8.68289C2.00018 9.08357 2.00018 9.57361 2.00018 10.5537V14.5C2.00018 17.3284 2.00018 18.7426 2.87886 19.6213C3.75754 20.5 5.17176 20.5 8.00018 20.5H16.0002C18.8286 20.5 20.2428 20.5 21.1215 19.6213C22.0002 18.7426 22.0002 17.3284 22.0002 14.5V10.5537C22.0002 9.57361 22.0002 9.08357 21.8868 8.68289C21.603 7.68055 20.8196 6.89716 19.8173 6.61342C19.4166 6.5 18.9266 6.5 17.9465 6.5C17.5805 6.5 17.3975 6.5 17.2271 6.47029C16.8047 6.39666 16.4172 6.18927 16.1217 5.87871C16.0024 5.75336 15.7032 5.30451 15.5002 5C15.1038 4.40544 14.9056 4.10816 14.6347 3.90367C14.4692 3.77879 14.2854 3.68039 14.0897 3.612C13.7693 3.5 13.412 3.5 12.6974 3.5Z",
  "M16.0002 13C16.0002 15.2091 14.2093 17 12.0002 17C9.79104 17 8.00018 15.2091 8.00018 13C8.00018 10.7909 9.79104 9 12.0002 9C14.2093 9 16.0002 10.7909 16.0002 13Z",
  "M19.1252 9.5H19.0002M19.2502 9.5C19.2502 9.63807 19.1383 9.75 19.0002 9.75C18.8621 9.75 18.7502 9.63807 18.7502 9.5C18.7502 9.36193 18.8621 9.25 19.0002 9.25C19.1383 9.25 19.2502 9.36193 19.2502 9.5Z",
];

const image01 = [
  "M6 7.5A1.5 1.5 0 1 0 9 7.5A1.5 1.5 0 1 0 6 7.5Z",
  "M2.5 12C2.5 7.52166 2.5 5.28249 3.89124 3.89124C5.28249 2.5 7.52166 2.5 12 2.5C16.4783 2.5 18.7175 2.5 20.1088 3.89124C21.5 5.28249 21.5 7.52166 21.5 12C21.5 16.4783 21.5 18.7175 20.1088 20.1088C18.7175 21.5 16.4783 21.5 12 21.5C7.52166 21.5 5.28249 21.5 3.89124 20.1088C2.5 18.7175 2.5 16.4783 2.5 12Z",
  "M5 21C9.37246 15.775 14.2741 8.88406 21.4975 13.5424",
];

const upload01 = [
  "M2.99994 17C2.99994 17.93 2.99994 18.395 3.10216 18.7765C3.37956 19.8117 4.18821 20.6204 5.22348 20.8978C5.60498 21 6.06997 21 6.99994 21L16.9999 21C17.9299 21 18.3949 21 18.7764 20.8978C19.8117 20.6204 20.6203 19.8117 20.8977 18.7765C20.9999 18.395 20.9999 17.93 20.9999 17",
  "M16.5 7.49993C16.5 7.49993 13.1858 2.99997 12 2.99996C10.8141 2.99995 7.50002 7.49996 7.50002 7.49996M12 3.99996V16",
];

const alertCircle = [
  "M2 12A10 10 0 1 0 22 12A10 10 0 1 0 2 12Z",
  "M12 8V12",
  "M12.125 15.75H12M12.25 15.75C12.25 15.8881 12.1381 16 12 16C11.8619 16 11.75 15.8881 11.75 15.75C11.75 15.6119 11.8619 15.5 12 15.5C12.1381 15.5 12.25 15.6119 12.25 15.75Z",
];

const clock01 = ["M2 12A10 10 0 1 0 22 12A10 10 0 1 0 2 12Z", "M12 8V12L14 14"];

const calendar = ["M4 6H20V20H4ZM4 10H20M8 3.5V7M16 3.5V7"];

export const CalendarIcon = (props: IconProps): JSX.Element => (
  <OutlineIcon {...props} paths={calendar} />
);

export const FileIcon = (props: IconProps): JSX.Element => (
  <OutlineIcon {...props} paths={file02} />
);

export const CameraIcon = (props: IconProps): JSX.Element => (
  <OutlineIcon {...props} paths={camera01} />
);

export const ImageIcon = (props: IconProps): JSX.Element => (
  <OutlineIcon {...props} paths={image01} />
);

export const UploadIcon = (props: IconProps): JSX.Element => (
  <OutlineIcon {...props} paths={upload01} />
);

export const ClockIcon = (props: IconProps): JSX.Element => (
  <OutlineIcon {...props} paths={clock01} />
);

export const AlertIcon = (props: IconProps): JSX.Element => (
  <OutlineIcon {...props} paths={alertCircle} />
);

export const SearchIcon = (props: IconProps): JSX.Element => (
  <OutlineIcon {...props} paths={search01} />
);

export const FilterIcon = (props: IconProps): JSX.Element => (
  <OutlineIcon {...props} paths={filterHorizontal} />
);

export const DeleteIcon = (props: IconProps): JSX.Element => (
  <OutlineIcon {...props} paths={delete02} />
);

export const CancelIcon = (props: IconProps): JSX.Element => (
  <OutlineIcon {...props} paths={cancel01} />
);

export const ArrowLeftIcon = (props: IconProps): JSX.Element => (
  <OutlineIcon {...props} paths={arrowLeft01} />
);

export const ArrowRightIcon = (props: IconProps): JSX.Element => (
  <OutlineIcon {...props} paths={arrowRight01} />
);

export const ArrowUpIcon = (props: IconProps): JSX.Element => (
  <OutlineIcon {...props} paths={arrowUp} />
);

export const ArrowDownIcon = (props: IconProps): JSX.Element => (
  <OutlineIcon {...props} paths={arrowDown} />
);

export const BellIcon = (props: IconProps): JSX.Element => <OutlineIcon {...props} paths={bell} />;

export const MailIcon = (props: IconProps): JSX.Element => <OutlineIcon {...props} paths={mail} />;

export const ShieldIcon = (props: IconProps): JSX.Element => (
  <OutlineIcon {...props} paths={shield} />
);

export const LogoutIcon = (props: IconProps): JSX.Element => (
  <OutlineIcon {...props} paths={logout} />
);

export const UserIcon = (props: IconProps): JSX.Element => <OutlineIcon {...props} paths={user} />;

export const PencilIcon = (props: IconProps): JSX.Element => (
  <OutlineIcon {...props} paths={pencil} />
);

export const AddIcon = (props: IconProps): JSX.Element => (
  <OutlineIcon {...props} paths={plusSignCircle} />
);

export const BackspaceIcon = (props: IconProps): JSX.Element => (
  <OutlineIcon {...props} paths={backspace} />
);

export const TickIcon = (props: IconProps): JSX.Element => (
  <OutlineIcon {...props} paths={tick02} />
);

export const FaceIdIcon = (props: IconProps): JSX.Element => (
  <OutlineIcon {...props} paths={faceId} />
);

export const FingerPrintIcon = (props: IconProps): JSX.Element => (
  <OutlineIcon {...props} paths={fingerPrint} />
);

export const UserCircleIcon = (props: IconProps): JSX.Element => (
  <OutlineIcon {...props} paths={userCircle} />
);
