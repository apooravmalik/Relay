# Operator provisioner design

Keep the first provisioner operator-only and small. Use Bash or Python with
a common Relay installer and one runtime-specific lifecycle implementation.
The following interface is a proposal.

~~~text
relay-admin doctor
relay-admin provision --tenant beta-a --runtime <runtime>
relay-admin status --tenant beta-a
relay-admin start --tenant beta-a
relay-admin stop --tenant beta-a
relay-admin revoke --tenant beta-a
relay-admin destroy --tenant beta-a
~~~

Provision in explicit steps with durable nonsecret state: check capacity,
create guest disk and network, generate unique guest and SSH identities,
install pinned dependencies and matched Relay components, configure a
dedicated service user and delegated cgroup, initialize private controller
and helper paths, enroll private connectivity, and verify readiness. Reuse
the existing SSH/transfer protocol and keep pairing separate from cloud
administration.

Run preflight before mutation, record ownership of created resources, and
resume only matching incomplete steps. Rollback must restore compatible
application and state, retaining recovery evidence while a task or transfer
is uncertain. Revoke access before deletion and confirm teardown. Keep
secrets outside the manifest and out of stdout and shell history.
[Experiment plan](EXPERIMENT_PLAN.md)
