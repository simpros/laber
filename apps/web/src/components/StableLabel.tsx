export default function StableLabel({
  active,
  idle,
  alternate,
}: {
  active: boolean;
  idle: string;
  alternate: string;
}) {
  return (
    <span className="inline-grid text-center">
      <span
        className="col-start-1 row-start-1 aria-hidden:invisible"
        aria-hidden={active}
      >
        {idle}
      </span>
      <span
        className="col-start-1 row-start-1 aria-hidden:invisible"
        aria-hidden={!active}
      >
        {alternate}
      </span>
    </span>
  );
}
