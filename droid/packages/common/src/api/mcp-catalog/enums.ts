export enum McpCatalogPath {
  Catalog = '/api/mcp/catalog',
}

/** Readers drop a category they do not know. */
export enum McpCatalogCategory {
  CodeAndRepos = 'code_and_repos',
  IssuesAndProjects = 'issues_and_projects',
  DocsAndKnowledge = 'docs_and_knowledge',
  Observability = 'observability',
  Security = 'security',
  DataAndDatabases = 'data_and_databases',
  CloudAndDeploy = 'cloud_and_deploy',
  Design = 'design',
  PaymentsAndCommerce = 'payments_and_commerce',
  Communication = 'communication',
  SalesAndSupport = 'sales_and_support',
  Productivity = 'productivity',
}
