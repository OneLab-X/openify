{{- define "shopkit.fullname" -}}{{ printf "%s-shopkit" .Release.Name | trunc 63 | trimSuffix "-" }}{{- end -}}
{{- define "shopkit.labels" -}}
app.kubernetes.io/name: shopkit
app.kubernetes.io/instance: {{ .Release.Name }}
app.kubernetes.io/version: {{ .Chart.AppVersion | quote }}
helm.sh/chart: {{ .Chart.Name }}-{{ .Chart.Version }}
{{- end -}}
{{- define "shopkit.selector" -}}
app.kubernetes.io/name: shopkit
app.kubernetes.io/instance: {{ .root.Release.Name }}
app.kubernetes.io/component: {{ .component }}
{{- end -}}
{{- define "shopkit.image" -}}{{ printf "%s/%s:%s" .root.Values.image.registry .name (default .root.Chart.AppVersion .root.Values.image.tag) }}{{- end -}}
{{- define "shopkit.secretName" -}}{{ default (printf "%s-secrets" (include "shopkit.fullname" .)) .Values.secrets.existingSecret }}{{- end -}}
{{- define "shopkit.redisUrl" -}}
{{- if .Values.redis.enabled -}}redis://{{ include "shopkit.fullname" . }}-redis:6379{{- else -}}{{ required "externalRedis.url is required when redis.enabled=false" .Values.externalRedis.url }}{{- end -}}
{{- end -}}
{{/* Environment shared by api and worker. */}}
{{- define "shopkit.appEnv" -}}
- name: NODE_ENV
  value: production
- name: PUBLIC_URL
  value: {{ .Values.publicUrl | quote }}
- name: DATABASE_URL
  valueFrom: { secretKeyRef: { name: {{ include "shopkit.secretName" . }}, key: DATABASE_URL } }
- name: REDIS_URL
  value: {{ include "shopkit.redisUrl" . | quote }}
- name: SESSION_SECRET
  valueFrom: { secretKeyRef: { name: {{ include "shopkit.secretName" . }}, key: SESSION_SECRET } }
- name: SHOPKIT_MASTER_KEY
  valueFrom: { secretKeyRef: { name: {{ include "shopkit.secretName" . }}, key: SHOPKIT_MASTER_KEY } }
- name: SHOPKIT_MASTER_KEY_VERSION
  value: {{ .Values.secrets.masterKeyVersion | quote }}
- name: REVALIDATE_SECRET
  valueFrom: { secretKeyRef: { name: {{ include "shopkit.secretName" . }}, key: REVALIDATE_SECRET } }
- name: SHOPKIT_DATA_DIR
  value: /data
- name: LOG_LEVEL
  value: {{ .Values.logLevel | quote }}
{{- with .Values.otelEndpoint }}
- name: OTEL_EXPORTER_OTLP_ENDPOINT
  value: {{ . | quote }}
{{- end }}
{{- with .Values.databaseReplicaUrl }}
- name: DATABASE_REPLICA_URL
  value: {{ . | quote }}
{{- end }}
{{- with .Values.secrets.metricsToken }}
- name: METRICS_TOKEN
  value: {{ . | quote }}
{{- end }}
{{- end -}}
{{- define "shopkit.dataVolume" -}}
- name: data
{{- if .Values.persistence.enabled }}
  persistentVolumeClaim: { claimName: {{ include "shopkit.fullname" . }}-data }
{{- else }}
  emptyDir: {}
{{- end }}
{{- end -}}
