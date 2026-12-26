import { attributeFacts, locationLabel } from "./locations";
import { profilesUsingGuardrail, sourceLabel } from "./model";
import { scannerDirection } from "./nemo-policy";
import { ChevronRight } from "lucide-react";
import type { Entity, State } from "./model";

export function GuardrailInfo({
  item,
  state,
  onProfile,
  policyJson,
  showConfiguration = true,
}: {
  item: Entity;
  state: State;
  onProfile: (id: string) => void;
  policyJson?: boolean;
  showConfiguration?: boolean;
}) {
  const profiles = profilesUsingGuardrail(state, item.id);
  const direction = scannerDirection(item.config, item.provider);
  const contentLabel = policyJson ? "NeMo Policy JSON" : item.config?.scannerType === "custom" ? "LLM prompt" : "Detection content";
  const emptyContent = policyJson ? "No Policy definition configured." : item.config?.scannerType === "custom" ? "No prompt configured." : "No detection content configured.";
  return (
    <div className="nm-info">
      <section aria-label="Control Intent">
        <h3>Control Intent</h3>
        <p className="nm-info-description">{item.description}</p>
      </section>
      <section aria-label="Ownership and scope">
        <h3>Ownership & scope</h3>
        <dl className="nm-info-facts">
          {[
            ["Control unit", item.unit],
            ["Custodian", item.custodian],
            ["Sign-off approver", item.approver],
            ["Mandatory", item.mandatory ? "Yes" : "No"],
            [
              "Target regions",
              locationLabel(item.location),
            ],
            ...attributeFacts(item.attributes),
            [
              "Last updated",
              new Date(item.updated).toLocaleString("en-GB", {
                timeZone: "Asia/Shanghai",
              }),
            ],
          ].map(([key, value]) => (
            <div key={key}>
              <dt>{key}</dt>
              <dd>{value}</dd>
            </div>
          ))}
        </dl>
      </section>
      {showConfiguration && <section aria-label={contentLabel}>
        <h3>{contentLabel}</h3>
        <p className="nm-prompt-content">
          {item.config?.content || emptyContent}
        </p>
        <dl className="nm-info-facts nm-config-meta">
          <div><dt>Guardrail provider</dt><dd>{sourceLabel(item)}</dd></div>
          <div>
            <dt>Scanner</dt>
            <dd>
              {item.config
                ? { custom: policyJson === undefined ? "GenAI" : policyJson ? "Custom Policy (JSON)" : "Prompt", regex: "Regex", keyword: "Keywords" }[
                    item.config.scannerType
                  ]
                : "Not specified"}
            </dd>
          </div>
          <div>
            <dt>Direction</dt>
            <dd>{policyJson && !direction ? "Defined by Policy rule stages"
              : policyJson === undefined || !direction ? item.config?.direction ?? "Not specified"
              : { request: "Input", response: "Output", both: "Input and output" }[direction]}</dd>
          </div>
          <div>
            <dt>Configuration version</dt>
            <dd title={item.config?.versionName}>v{item.version}.0</dd>
          </div>
        </dl>
      </section>}
      <section aria-label="Used by Profiles">
        <div className="nm-info-section-head">
          <h3>Used by Profiles</h3>
          <span>{profiles.length}</span>
        </div>
        {profiles.length ? (
          <div
            className={`nm-profile-refs ${profiles.length > 3 ? "nm-module-scroll" : ""}`}
            aria-label="Profile references"
          >
            {profiles.map((profile) => (
              <button
                className="nm-profile-ref"
                key={profile.id}
                onClick={() => onProfile(profile.id)}
              >
                <span>
                  <strong>{profile.name}</strong>
                  <small>Deployed reference</small>
                </span>
                <ChevronRight size={16} />
              </button>
            ))}
          </div>
        ) : (
          <p className="nm-muted">No deployed Profile references this Guardrail.</p>
        )}
      </section>
    </div>
  );
}
