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
