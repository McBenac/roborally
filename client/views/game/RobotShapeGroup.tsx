// The robot shapes as one radio group, a tile per shape with its robot over its name: the
// owner's Robots option in the lobby, which leads with "Player profile", and Edit profile's
// Your robot, the four shapes alone. The keys are `useRovingRadios`, as in `RadioGroup`;
// unlike that group this one lays out its own track, since both places draw the same one.
import { ROBOT_SHAPE_NAMES, ROBOT_SHAPES } from '../../../both/robotShapes.ts';
import type { RobotShape } from '../../../both/robotShapes.ts';
import { robotSrc } from '../../lib/robotPictures.ts';
import { useRovingRadios } from './useRovingRadios.ts';

// A seat sets a robot's color and a picker has no seat, so every shape is shown in White.
const PICTURE_ROBOT = 4;

// Five tiles need 262px: "profile" is 44px wide at 14px, and a tile pads 2px a side. 300 is
// from the label's first wording, "Players choose", and leaves room for a wider font.
// Narrower, the shapes go two by two under a "Player profile" across both columns.
const TRACK_CHOOSE =
  'grid w-full grid-cols-2 gap-1 rounded-2xl bg-raised p-1 @min-[300px]:grid-cols-5 @min-[300px]:rounded-xl';
const TRACK_SHAPES = 'grid w-full grid-cols-4 gap-1 rounded-xl bg-raised p-1';
const TILE =
  'flex h-16 flex-col items-center justify-center gap-[5px] rounded-control border-0 px-0.5 text-xs leading-none font-semibold whitespace-nowrap focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-teal';
// Two lines in a tile's height where five fit a row; else a 32px radio, the lobby's other look.
const CHOOSE =
  'col-span-2 flex h-8 max-md:min-h-11 items-center justify-center rounded-full border-0 px-2 text-sm leading-none font-semibold whitespace-nowrap focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-teal @min-[300px]:col-span-1 @min-[300px]:h-16 @min-[300px]:rounded-control @min-[300px]:px-0.5 @min-[300px]:leading-tight @min-[300px]:whitespace-normal';
const CHECKED = 'cursor-pointer bg-teal text-navy';
const IDLE = 'cursor-pointer bg-transparent text-white/70 hover:bg-raised-hover hover:text-white';

/** A shape's robot, decorative: the words beside it name the shape. */
export function ShapePicture({ shape, className }: { shape: RobotShape; className: string }) {
  return (
    <img className={className} src={robotSrc(PICTURE_ROBOT, { shape })} alt="" draggable={false} />
  );
}

export interface RobotShapeGroupProps {
  labelledBy: string;
  // Leads with "Player profile", whose value is '' as `setGameRobotShape` takes it.
  playersChoose?: boolean;
  checked: RobotShape | '';
  // Called for a choice that is not checked already.
  onChoose: (shape: RobotShape | '') => void;
}

export function RobotShapeGroup({
  labelledBy,
  playersChoose = false,
  checked,
  onChoose,
}: RobotShapeGroupProps) {
  const values: readonly (RobotShape | '')[] = playersChoose ? ['', ...ROBOT_SHAPES] : ROBOT_SHAPES;
  const checkedIndex = values.indexOf(checked);
  const radio = useRovingRadios(values.length, checkedIndex, (index) => onChoose(values[index]));

  return (
    // Its own container, so the track's layout follows the room it is given.
    <div className="@container">
      <div
        role="radiogroup"
        aria-labelledby={labelledBy}
        className={playersChoose ? TRACK_CHOOSE : TRACK_SHAPES}
      >
        {values.map((value, index) => {
          const look = index === checkedIndex ? CHECKED : IDLE;
          return value === '' ? (
            <button key="" {...radio(index)} className={`${CHOOSE} ${look}`}>
              Player profile
            </button>
          ) : (
            <button key={value} {...radio(index)} className={`${TILE} ${look}`}>
              <ShapePicture shape={value} className="size-9 flex-none" />
              <span>{ROBOT_SHAPE_NAMES[value]}</span>
            </button>
          );
        })}
      </div>
    </div>
  );
}
