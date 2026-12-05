import { IntegrationType } from '../../../integrations/enums';
import { ScmCloudAppProvider } from './enums';
import {
  AzureDevOpsScmAppSchema,
  GithubScmAppSchema,
  OAuthClientScmAppSchema,
} from './schema';

/** Each provider's vault entry: what Prem accepts and Settings templates. */
export const SCM_CLOUD_APP_ENTRY_SCHEMAS = {
  [ScmCloudAppProvider.Github]: GithubScmAppSchema,
  [ScmCloudAppProvider.Gitlab]: OAuthClientScmAppSchema,
  [ScmCloudAppProvider.GitlabPersonal]: OAuthClientScmAppSchema,
  [ScmCloudAppProvider.Bitbucket]: OAuthClientScmAppSchema,
  [ScmCloudAppProvider.AzureDevOps]: AzureDevOpsScmAppSchema,
} as const;

/**
 * The deployment apps each cloud integration connects through, in lookup
 * order: Prem uses the first app whose file is not missing. Personal
 * integrations share their organization integration's app, and personal
 * GitLab falls back to the organization app until its own is set up.
 */
export const SCM_CLOUD_APP_KEYS_BY_INTEGRATION: Partial<
  Record<IntegrationType, readonly ScmCloudAppProvider[]>
> = {
  [IntegrationType.GITHUB]: [ScmCloudAppProvider.Github],
  [IntegrationType.GITHUB_PERSONAL]: [ScmCloudAppProvider.Github],
  [IntegrationType.GITLAB]: [ScmCloudAppProvider.Gitlab],
  [IntegrationType.GITLAB_PERSONAL]: [
    ScmCloudAppProvider.GitlabPersonal,
    ScmCloudAppProvider.Gitlab,
  ],
  [IntegrationType.BITBUCKET]: [ScmCloudAppProvider.Bitbucket],
  [IntegrationType.BITBUCKET_PERSONAL]: [ScmCloudAppProvider.Bitbucket],
  [IntegrationType.AZURE_DEVOPS]: [ScmCloudAppProvider.AzureDevOps],
  [IntegrationType.AZURE_DEVOPS_PERSONAL]: [ScmCloudAppProvider.AzureDevOps],
};
