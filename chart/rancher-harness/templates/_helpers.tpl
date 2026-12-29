{{/*
Expand the name of the chart.
*/}}
{{- define "rancher-harness.name" -}}
{{- default .Chart.Name .Values.nameOverride | trunc 63 | trimSuffix "-" }}
{{- end }}

{{/*
Create a default fully qualified app name.
We truncate at 63 chars because some Kubernetes name fields are limited to this (by the DNS naming spec).
If release name contains chart name it will be used as a full name.
*/}}
{{- define "rancher-harness.fullname" -}}
{{- if .Values.fullnameOverride }}
{{- .Values.fullnameOverride | trunc 63 | trimSuffix "-" }}
{{- else }}
{{- $name := default .Chart.Name .Values.nameOverride }}
{{- if contains $name .Release.Name }}
{{- .Release.Name | trunc 63 | trimSuffix "-" }}
{{- else }}
{{- printf "%s-%s" .Release.Name $name | trunc 63 | trimSuffix "-" }}
{{- end }}
{{- end }}
{{- end }}

{{/*
Create chart name and version as used by the chart label.
*/}}
{{- define "rancher-harness.chart" -}}
{{- printf "%s-%s" .Chart.Name .Chart.Version | replace "+" "_" | trunc 63 | trimSuffix "-" }}
{{- end }}

{{/*
Common labels
*/}}
{{- define "rancher-harness.labels" -}}
helm.sh/chart: {{ include "rancher-harness.chart" . }}
{{ include "rancher-harness.selectorLabels" . }}
{{- if .Chart.AppVersion }}
app.kubernetes.io/version: {{ .Chart.AppVersion | quote }}
{{- end }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
{{- end }}

{{/*
Selector labels
*/}}
{{- define "rancher-harness.selectorLabels" -}}
app.kubernetes.io/name: {{ include "rancher-harness.name" . }}
app.kubernetes.io/instance: {{ .Release.Name }}
{{- end }}

{{/*
Create the name of the service account to use
*/}}
{{- define "rancher-harness.serviceAccountName" -}}
{{- if .Values.serviceAccount.create }}
{{- default (include "rancher-harness.fullname" .) .Values.serviceAccount.name }}
{{- else }}
{{- default "default" .Values.serviceAccount.name }}
{{- end }}
{{- end }}

{{/* The agents' checkout on the data volume (the repository comes from the config `checkout.repo`). */}}
{{- define "rancher-harness.checkoutDir" -}}
/data/workspace/checkout
{{- end }}

{{/* ConfigMaps whose keys form the config bundle (see `rancher-harness bundle`); at least one is required. */}}
{{- define "rancher-harness.configMaps" -}}
{{- $names := list }}
{{- if .Values.config.files }}{{ $names = append $names (printf "%s-config" (include "rancher-harness.fullname" .)) }}{{ end }}
{{- if .Values.config.git.url }}{{ $names = append $names (printf "%s-config-git" (include "rancher-harness.fullname" .)) }}{{ end }}
{{- $names = concat $names .Values.config.existingConfigMaps }}
{{- if not $names }}
{{- fail "no configuration: set config.git.url, config.existingConfigMaps or config.files" }}
{{- end }}
{{- $names | toJson }}
{{- end }}

{{/* Environment shared by the harness container and the setup init container. */}}
{{- define "rancher-harness.env" -}}
- name: RANCHER_HARNESS_CONFIG_BUNDLE
  value: /config-bundle
- name: RANCHER_HARNESS_SETTINGS_BACKEND
  value: kubernetes
- name: RANCHER_HARNESS_SETTINGS_CONFIGMAP
  value: {{ include "rancher-harness.fullname" . }}-settings
- name: RANCHER_HARNESS_SETTINGS_SECRET
  value: {{ include "rancher-harness.secretName" . }}
- name: RANCHER_HARNESS_STATE_CONFIGMAP
  value: {{ include "rancher-harness.stateConfigMap" . }}
- name: RANCHER_HARNESS_NAMESPACE
  valueFrom:
    fieldRef:
      fieldPath: metadata.namespace
- name: NODE_EXTRA_CA_CERTS
  value: /var/run/secrets/kubernetes.io/serviceaccount/ca.crt
- name: RANCHER_HARNESS_CHECKOUT
  value: {{ include "rancher-harness.checkoutDir" . | quote }}
- name: HOME
  value: /data/home
{{- if .Values.workspaces.perRun }}
# Each run works in its own git worktree of the checkout (see values.yaml `workspaces`).
- name: RANCHER_HARNESS_WORKSPACES
  value: /data/workspace/runs
{{- end }}
{{- with .Values.extraEnv }}
{{ toYaml . }}
{{- end }}
{{- end }}

{{/* Name of the Secret with the sensitive environment variables. */}}
{{- define "rancher-harness.secretName" -}}
{{- default (printf "%s-secrets" (include "rancher-harness.fullname" .)) .Values.secrets.existingSecret }}
{{- end }}

{{/* Name of the ConfigMap holding the documents the built-in steps keep across runs. */}}
{{- define "rancher-harness.stateConfigMap" -}}
{{- default (printf "%s-state" (include "rancher-harness.fullname" .)) .Values.state.existingConfigMap }}
{{- end }}

{{/*
Host headers the dashboard accepts. In the cluster the pod is only reached through its Service – Rancher's service proxy
(behind Rancher's login) or the Ingress – whose Host headers vary, so any host is accepted.
*/}}
{{- define "rancher-harness.allowedHosts" -}}
*
{{- end }}

{{/*
Settings given through Helm, as JSON: `runner` (settings.json fields), `plain` (ConfigMap keys), `secret` (Secret keys).
Precedence: settingsFile < settings.initial / settings.env / secrets.env. The file's `checkout` (a local path; `target` up to 1.4.1)
is ignored: in the cluster it is the chart's, on the data volume.
*/}}
{{- define "rancher-harness.helmSettings" -}}
{{- $file := dict }}
{{- if .Values.settingsFile }}
{{- $file = .Values.settingsFile | fromJson }}
{{- if hasKey $file "Error" }}{{ fail (printf "settingsFile is not valid JSON: %s" $file.Error) }}{{ end }}
{{- end }}
{{- $secret := dict }}
{{- range $key, $value := ($file.env | default dict) }}{{ if $value }}{{ $_ := set $secret $key (toString $value) }}{{ end }}{{ end }}
{{- range $key, $value := .Values.secrets.env }}{{ if $value }}{{ $_ := set $secret $key (toString $value) }}{{ end }}{{ end }}
{{- $plain := dict }}
{{- range $key, $value := .Values.settings.env }}{{ $_ := set $plain $key (toString $value) }}{{ $_ := unset $secret $key }}{{ end }}
{{- $runner := mergeOverwrite (omit $file "env" "checkout" "target") (deepCopy .Values.settings.initial) }}
{{- dict "runner" $runner "plain" $plain "secret" $secret | toJson }}
{{- end }}
