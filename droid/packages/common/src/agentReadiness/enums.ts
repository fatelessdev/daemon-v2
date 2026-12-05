/**
 * Agent Readiness Droid - Enum Definitions
 *
 * This file defines the TypeScript enums used by the Agent Readiness Droid
 * for evaluating repository readiness.
 */

/**
 * All possible readiness criterion identifiers
 */
export enum ReadinessCriterionId {
  // Style / Validation
  LintConfig = 'lint_config',
  TypeCheck = 'type_check',
  Formatter = 'formatter',
  PreCommitHooks = 'pre_commit_hooks',
  StrictTyping = 'strict_typing',
  NamingConsistency = 'naming_consistency',
  CyclomaticComplexity = 'cyclomatic_complexity',
  LargeFileDetection = 'large_file_detection',
  DeadCodeDetection = 'dead_code_detection',
  DuplicateCodeDetection = 'duplicate_code_detection',
  CodeModularization = 'code_modularization',
  TechDebtTracking = 'tech_debt_tracking',
  NPlusOneDetection = 'n_plus_one_detection',
  // Build System
  BuildCmdDoc = 'build_cmd_doc',
  DepsPinned = 'deps_pinned',
  VcsCliTools = 'vcs_cli_tools',
  AutomatedPrReview = 'automated_pr_review',
  AgenticDevelopment = 'agentic_development',
  FastCiFeedback = 'fast_ci_feedback',
  BuildPerformanceTracking = 'build_performance_tracking',
  DeploymentFrequency = 'deployment_frequency',
  SingleCommandSetup = 'single_command_setup',
  FeatureFlagInfrastructure = 'feature_flag_infrastructure',
  ReleaseNotesAutomation = 'release_notes_automation',
  ProgressiveRollout = 'progressive_rollout',
  RollbackAutomation = 'rollback_automation',
  MonorepoTooling = 'monorepo_tooling',
  HeavyDependencyDetection = 'heavy_dependency_detection',
  UnusedDependenciesDetection = 'unused_dependencies_detection',
  VersionDriftDetection = 'version_drift_detection',
  ReleaseAutomation = 'release_automation',
  DeadFeatureFlagDetection = 'dead_feature_flag_detection',
  // Testing
  UnitTestsExist = 'unit_tests_exist',
  IntegrationTestsExist = 'integration_tests_exist',
  UnitTestsRunnable = 'unit_tests_runnable',
  TestPerformanceTracking = 'test_performance_tracking',
  FlakyTestDetection = 'flaky_test_detection',
  TestCoverageThresholds = 'test_coverage_thresholds',
  TestNamingConventions = 'test_naming_conventions',
  TestIsolation = 'test_isolation',
  InteractiveQaExists = 'interactive_qa_exists',
  InteractiveQaRunnable = 'interactive_qa_runnable',
  // Docs
  AgentsMd = 'agents_md',
  Readme = 'readme',
  AutomatedDocGeneration = 'automated_doc_generation',
  Skills = 'skills',
  DocumentationFreshness = 'documentation_freshness',
  ApiSchemaDocs = 'api_schema_docs',
  ServiceFlowDocumented = 'service_flow_documented',
  AgentsMdValidation = 'agents_md_validation',
  // Dev Environment
  Devcontainer = 'devcontainer',
  EnvTemplate = 'env_template',
  LocalServicesSetup = 'local_services_setup',
  DatabaseSchema = 'database_schema',
  DevcontainerRunnable = 'devcontainer_runnable',
  // Debugging / Operations
  StructuredLogging = 'structured_logging',
  DistributedTracing = 'distributed_tracing',
  MetricsCollection = 'metrics_collection',
  CodeQualityMetrics = 'code_quality_metrics',
  ErrorTrackingContextualized = 'error_tracking_contextualized',
  AlertingConfigured = 'alerting_configured',
  RunbooksDocumented = 'runbooks_documented',
  DeploymentObservability = 'deployment_observability',
  HealthChecks = 'health_checks',
  CircuitBreakers = 'circuit_breakers',
  ProfilingInstrumentation = 'profiling_instrumentation',
  // Security
  BranchProtection = 'branch_protection',
  SecretScanning = 'secret_scanning',
  Codeowners = 'codeowners',
  AutomatedSecurityReview = 'automated_security_review',
  DependencyUpdateAutomation = 'dependency_update_automation',
  GitignoreComprehensive = 'gitignore_comprehensive',
  DastScanning = 'dast_scanning',
  PiiHandling = 'pii_handling',
  PrivacyCompliance = 'privacy_compliance',
  SecretsManagement = 'secrets_management',
  LogScrubbing = 'log_scrubbing',
  MinReleaseAge = 'min_release_age',
  // Task Discovery
  IssueTemplates = 'issue_templates',
  IssueLabelingSystem = 'issue_labeling_system',
  BacklogHealth = 'backlog_health',
  PrTemplates = 'pr_templates',
  // Product & Experimentation
  ProductAnalyticsInstrumentation = 'product_analytics_instrumentation',
  ErrorToInsightPipeline = 'error_to_insight_pipeline',
}

/**
 * All possible readiness category identifiers
 */
export enum ReadinessCategoryId {
  Style = 'style',
  Build = 'build',
  Testing = 'testing',
  Docs = 'docs',
  DevEnv = 'dev_env',
  Debugging = 'debugging',
  Security = 'security',
  TaskDiscovery = 'task_discovery',
  Product = 'product',
}

/**
 * Readiness level identifiers for the new level-based system
 */
export enum ReadinessLevel {
  Level1 = 1,
  Level2 = 2,
  Level3 = 3,
  Level4 = 4,
  Level5 = 5,
}

/**
 * Outcome of the mission readiness gate that runs before a Mission starts.
 * `Ok` means the repository is ready enough (level >= 4, or an empty/new
 * project); every other value surfaces a warning to the user.
 */
export enum MissionReadinessGateState {
  /** Ready enough: proceed without a warning */
  Ok = 'ok',
  /** Not a git repository and the folder has contents */
  NoGit = 'no_git',
  /** Git repository with no remote configured and the repo is non-empty */
  NoRemote = 'no_remote',
  /** Git repository with a remote but no agent readiness report exists */
  NoReport = 'no_report',
  /** Git repository with a remote and a report whose level is below 4 */
  LowScore = 'low_score',
}

/**
 * Evaluation scope for a criterion
 */
export enum ReadinessCriterionScope {
  /**
   * Repository scope: Evaluated once for the entire repository
   * Examples: devcontainer, codeowners, readme
   * Denominator is always 1
   */
  Repository = 'repository',

  /**
   * Application scope: Evaluated once per application in the repository
   * Examples: lint_config, type_check, unit_tests_exist
   * Denominator equals the number of applications identified
   */
  Application = 'application',
}

/**
 * Which repositories an org-defined custom criterion is evaluated for
 */
export enum CustomCriterionRepoTargeting {
  /** Every repository in the organization, including ones added later */
  AllRepositories = 'all_repositories',
  /** Only the repositories listed on the criterion */
  SelectedRepositories = 'selected_repositories',
}
