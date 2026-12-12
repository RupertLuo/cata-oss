import { useEffect, useState } from "react";

import { readAppVersion } from "../../platform/app-version";
import { CatalystMark } from "./CatalystMark";

export function RailBrand() {
  const [version, setVersion] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    void readAppVersion()
      .then((value) => {
        if (active) setVersion(value);
      });
    return () => {
      active = false;
    };
  }, []);

  return (
    <div aria-label="Cata" className="rail-brand">
      <span aria-hidden="true" className="rail-brand-mark">
        <CatalystMark />
      </span>
      <span className="rail-brand-name">Cata</span>
      {version ? <span className="rail-brand-version">v{version}</span> : null}
    </div>
  );
}
