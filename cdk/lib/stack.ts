import * as path from 'node:path';
import {
  Annotations,
  CfnOutput,
  DefaultStackSynthesizer,
  Duration,
  RemovalPolicy,
  Stack,
  StackProps,
  Tags,
  aws_apigateway as apigateway,
  aws_budgets as budgets,
  aws_cloudwatch as cloudwatch,
  aws_cloudwatch_actions as cwActions,
  aws_codebuild as codebuild,
  aws_ec2 as ec2,
  aws_ecs as ecs,
  aws_events as events,
  aws_events_targets as targets,
  aws_iam as iam,
  aws_lambda as lambda,
  aws_lambda_nodejs as nodejs,
  aws_logs as logs,
  aws_s3 as s3,
  aws_sns as sns,
  aws_sns_subscriptions as subs,
  aws_stepfunctions as sfn,
} from 'aws-cdk-lib';
import { Construct } from 'constructs';
import { DEFAULT_PERMISSIONS_BOUNDARY, DEFAULT_SHAPES, GrunConfig, allowList, allowListDefine, costTags, orgCaps, qualifier, refTypeOrgs, stackName } from './config';
import { LAMBDA_ENV_LIMIT, lambdaEnvBytes } from './env-size';
import { applyIdentityRules } from './iam';
import { OrgRunners } from './org-runners';
import { RunnerImage, retention } from './runner-image';
import type { SyncConfig } from '../lambda/secret-sync/handler';

export interface GrunStackProps extends StackProps {
  config: GrunConfig;
  /** The private CA as a file, resolved by the caller. */
  caFile?: string;
}

const LAMBDA_ROOT = path.join(__dirname, '..', 'lambda');

/** ORG_CAPS and the tag that names an organisation on its tasks, for the selector and the requeue; nothing without a cap. */
function orgCapEnvironment(config: GrunConfig): Record<string, string> {
  const caps = orgCaps(config);
  return caps ? { ORG_CAPS: JSON.stringify(caps), ORG_TAG_KEY: costTags(config).companyKey } : {};
}

/** Room kept under the environment limit when the optional allow list copy is added. */
const ENV_SLACK_BYTES = 256;

export class GrunStack extends Stack {
  public readonly cluster: ecs.Cluster;
  public readonly alertTopic: sns.Topic;
  public readonly orgs: Record<string, OrgRunners> = {};
  private hasOrgCaps = false;

  constructor(scope: Construct, id: string, props: GrunStackProps) {
    // The stack deploys through the bootstrap of its own qualifier (cdk.qualifier):
    // the roles and the buckets it uses are cdk-<qualifier>-*, which the Deploy
    // boundary (boundary/) names. The bootstrap is the estate's to deploy.
    super(scope, id, { ...props, synthesizer: props.synthesizer ?? new DefaultStackSynthesizer({ qualifier: qualifier(props.config) }) });
    const { config } = props;
    const name = stackName(config);
    if (id !== name) throw new Error(`the stack must be called ${name}`);

    // Every role of the stack: named grun-<env>-..., no path, with the boundary.
    applyIdentityRules(this, config.iam?.permissionsBoundary ?? DEFAULT_PERMISSIONS_BOUNDARY, name);
    // Cost allocation: the budget below filters on the component tag. Each
    // organisation adds its own company tag (see OrgRunners).
    const tagNames = costTags(config);
    Tags.of(this).add(tagNames.componentKey, tagNames.componentValue);
    Tags.of(this).add(tagNames.environmentKey, config.env);

    const shapes = config.shapes ?? DEFAULT_SHAPES;

    // ---- network: an existing VPC, public subnets, no NAT
    const vpc = ec2.Vpc.fromVpcAttributes(this, 'Vpc', {
      vpcId: config.network.vpcId,
      availabilityZones: config.network.availabilityZones,
      publicSubnetIds: config.network.publicSubnetIds,
    });
    const publicSubnets = vpc.publicSubnets;
    let securityGroups: ec2.ISecurityGroup[];
    if (config.network.securityGroupIds?.length) {
      securityGroups = config.network.securityGroupIds.map((sg, i) => ec2.SecurityGroup.fromSecurityGroupId(this, `RunnerSg${i}`, sg));
    } else {
      const sg = new ec2.SecurityGroup(this, 'RunnerSg', {
        vpc,
        description: `${name} runner tasks: no inbound, all outbound`,
        allowAllOutbound: true,
      });
      new CfnOutput(this, 'RunnerSecurityGroupId', {
        description: 'Security group of the runner tasks. Admit it where the runners must reach in (private gateway, EKS endpoint).',
        value: sg.securityGroupId,
      });
      securityGroups = [sg];
    }

    // ---- one cluster for every provider: the task cap counts it
    this.cluster = new ecs.Cluster(this, 'Cluster', {
      clusterName: name,
      vpc,
      enableFargateCapacityProviders: true,
    });

    // ---- alerts
    this.alertTopic = new sns.Topic(this, 'Alerts', { displayName: `${name} alerts` });
    for (const email of config.alerts.emails) this.alertTopic.addSubscription(new subs.EmailSubscription(email));

    // ---- the runner image
    const image = new RunnerImage(this, 'RunnerImage', { config, caFile: props.caFile });

    // ---- reports bucket for the measurement tool (no expiry)
    const reportsBucket = new s3.Bucket(this, 'Reports', {
      bucketName: config.reports?.bucketName,
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      encryption: s3.BucketEncryption.S3_MANAGED,
      enforceSSL: true,
      versioned: true,
      removalPolicy: RemovalPolicy.RETAIN,
    });

    // ---- provider selector: routing and the task cap
    const cap = config.costCap ?? {};
    const maxTasks = cap.maxConcurrentTasks ?? 20;
    const allowDefine = allowListDefine(config);
    this.hasOrgCaps = orgCaps(config) !== undefined;
    const selector = new nodejs.NodejsFunction(this, 'ProviderSelector', {
      description: 'Routes a job to the runner shape its label asks for and refuses it when the task cap is reached or the organisation does not allow it',
      entry: path.join(LAMBDA_ROOT, 'provider-selector', 'handler.ts'),
      handler: 'handler',
      runtime: lambda.Runtime.NODEJS_22_X,
      architecture: lambda.Architecture.ARM_64,
      timeout: Duration.seconds(10),
      memorySize: 256,
      environment: {
        CLUSTER_ARN: this.cluster.clusterArn,
        MAX_CONCURRENT_TASKS: String(maxTasks),
        ON_EXCEED: cap.onExceed ?? 'skip',
        SHAPE_LABELS: [...shapes].sort((a, b) => a.vcpu - b.vcpu || a.memoryGiB - b.memoryGiB).map((s) => s.label).join(','),
        STACK_NAME: name,
        ...(allowDefine ? { ALLOW_LIST_EXPECTED: '1' } : {}),
        ...orgCapEnvironment(config),
      },
      logGroup: new logs.LogGroup(this, 'ProviderSelectorLogs', {
        retention: retention(config.logRetentionDays ?? 30),
        removalPolicy: RemovalPolicy.DESTROY,
      }),
      bundling: { externalModules: ['@aws-sdk/*'], sourceMap: false, ...(allowDefine ? { define: allowDefine } : {}) },
    });
    selector.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ['ecs:ListTasks'],
        resources: ['*'],
        conditions: { ArnEquals: { 'ecs:cluster': this.cluster.clusterArn } },
      }),
    );
    this.allowDescribeTasks(selector);
    const capRefused = new cloudwatch.Metric({
      namespace: 'Grun',
      metricName: 'CapRefused',
      dimensionsMap: { Stack: name },
      statistic: 'Sum',
      period: Duration.minutes(5),
    });
    new cloudwatch.Alarm(this, 'TaskCapReached', {
      alarmDescription: `${name}: a job was refused because ${maxTasks} runner tasks are already running`,
      metric: capRefused,
      threshold: 1,
      evaluationPeriods: 1,
      comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
      treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
    }).addAlarmAction(new cwActions.SnsAction(this.alertTopic));

    // ---- one runner stack per organisation
    for (const org of config.orgs) {
      this.orgs[org.name] = new OrgRunners(this, org.name, {
        config,
        org,
        shapes,
        vpc,
        publicSubnets,
        securityGroups,
        cluster: this.cluster,
        imageBuilder: image.builder,
        providerSelector: selector,
        alertTopic: this.alertTopic,
        reportsBucket,
        firstOrg: org === config.orgs[0],
      });
    }

    // ---- the selector asks GitHub, as the organisation's App, whether a ref is a tag (allow entries with refTypes)
    this.addRefTypeLookup(config, name, selector);
    this.addTransitionalAllowList(config, selector);

    // ---- a runner again for a job still queued after its runner went away
    if (config.runner?.requeue ?? true) this.addRequeue(config, name, maxTasks, allowDefine);

    // ---- failed image builds go to the same people
    this.addImageBuildAlert(name, image.buildProject());

    // ---- secret sync: sluis export -> the runners' own secrets
    this.addSecretSync(config);

    // ---- spend guard
    this.addBudget(config, name);

    new CfnOutput(this, 'ReportsBucketName', { value: reportsBucket.bucketName });
    new CfnOutput(this, 'ClusterName', { value: this.cluster.clusterName });
    new CfnOutput(this, 'AlertsTopicArn', { value: this.alertTopic.topicArn });
  }

  /**
   * Alerts when the runner image build fails, on the alerts topic.
   *
   * An EventBridge rule on the builder's CodeBuild project, not the library's
   * failedImageBuildsTopic: that one is a CodeStar Notifications rule, whose
   * creation races the service-linked role of the service on a fresh account
   * ("Invalid request provided: AWS::CodeStarNotifications::NotificationRule").
   * STOPPED is left out: somebody asked for it.
   */
  private addImageBuildAlert(name: string, project: codebuild.IProject): void {
    // The SnsTopic target adds the topic policy statement for events.amazonaws.com; the topic has no key.
    project.onStateChange('ImageBuildFailed', {
      description: `${name}: the runner image build failed`,
      eventPattern: { detail: { 'build-status': ['FAILED', 'FAULT', 'TIMED_OUT'] } },
      target: new targets.SnsTopic(this.alertTopic, {
        message: events.RuleTargetInput.fromText(
          `${name}: runner image build ${events.EventField.fromPath('$.detail.build-status')} ` +
            `(project ${events.EventField.fromPath('$.detail.project-name')}, build ${events.EventField.fromPath('$.detail.build-id')}). ` +
            `Logs: ${events.EventField.fromPath('$.detail.additional-information.logs.deep-link')}`,
        ),
      }),
    });
  }

  /**
   * The requeue function (lambda/requeue): every five minutes it looks at every
   * queued job of the organisations' repositories, whatever became of the runner
   * the webhook started for it (deferred at the task cap, reaped idle, stolen),
   * and starts a runner for each that no idle or starting runner of the stack
   * covers, the oldest first, while the task cap holds. GitHub sends the queued
   * webhook only once.
   */
  /**
   * With per-organisation caps a function counts an organisation's tasks by their tag, which
   * only DescribeTasks returns. Added only then, on this cluster only.
   */
  private allowDescribeTasks(fn: nodejs.NodejsFunction): void {
    if (!this.hasOrgCaps) return;
    fn.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ['ecs:DescribeTasks'],
        resources: ['*'],
        conditions: { ArnEquals: { 'ecs:cluster': this.cluster.clusterArn } },
      }),
    );
  }

  /**
   * Transitional: the selector, the admission gate, keeps the allow list in its environment as
   * well as in its bundle (the bundle wins). An in-place update can run the previous code for a
   * moment with the new configuration, and that code reads only the variable and admits
   * everything without it. Remove this in a later release, once every stack runs code that
   * reads the bundle. The copy is left out, with a warning, when it would not fit under the
   * 4 KB limit of the function's environment.
   */
  private addTransitionalAllowList(config: GrunConfig, selector: nodejs.NodejsFunction): void {
    const allow = allowList(config);
    if (!allow) return;
    const text = JSON.stringify(allow);
    const env = this.resolve((selector.node.defaultChild as lambda.CfnFunction).environment) as { variables?: Record<string, unknown> };
    const bytes = lambdaEnvBytes({ ...env.variables, ALLOW_LIST: text });
    if (bytes > LAMBDA_ENV_LIMIT - ENV_SLACK_BYTES) {
      Annotations.of(this).addWarningV2(
        'grun:allow-list-env-copy-omitted',
        `The allow list (${Buffer.byteLength(text)} bytes) does not fit the selector's environment with the rest (${bytes} of ${LAMBDA_ENV_LIMIT} bytes); only the copy in its code is set.`,
      );
      return;
    }
    selector.addEnvironment('ALLOW_LIST', text);
  }

  /**
   * For the organisations with an allow entry that has refTypes: the selector may read the two
   * secrets of the organisation's App (the requeue already reads them) to ask GitHub whether a
   * job's head_branch is a tag, and an alarm says when it could not (the job is then refused).
   * Nothing is added when no entry has refTypes.
   */
  private addRefTypeLookup(config: GrunConfig, name: string, selector: nodejs.NodejsFunction): void {
    const names = refTypeOrgs(config);
    if (names.length === 0) return;
    const apps: Record<string, { githubSecretArn: string; privateKeySecretArn: string }> = {};
    for (const org of names) {
      const s = this.orgs[org].secrets;
      s.github.grantRead(selector);
      s.privateKey.grantRead(selector);
      apps[org.toLowerCase()] = { githubSecretArn: s.github.secretArn, privateKeySecretArn: s.privateKey.secretArn };
    }
    selector.addEnvironment('GITHUB_APPS', this.toJsonString(apps));
    new cloudwatch.Alarm(this, 'RefTypeLookupFailed', {
      alarmDescription: `${name}: the provider selector could not tell whether a job's ref is a tag, so it refused the job (GitHub error, or an App that cannot read the repository's tags); a release may be waiting`,
      metric: new cloudwatch.Metric({ namespace: 'Grun', metricName: 'RefTypeLookupFailed', dimensionsMap: { Stack: name }, statistic: 'Sum', period: Duration.minutes(5) }),
      threshold: 1,
      evaluationPeriods: 1,
      comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
      treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
    }).addAlarmAction(new cwActions.SnsAction(this.alertTopic));
  }

  private addRequeue(config: GrunConfig, name: string, maxTasks: number, allowDefine: Record<string, string> | undefined): void {
    const orgTargets = config.orgs.map((org) => {
      const runners = this.orgs[org.name].runners;
      // The library keeps its state machine private; this is the only handle on it.
      const orchestrator = (runners as unknown as { orchestrator: sfn.StateMachine }).orchestrator;
      if (!orchestrator?.stateMachineArn) throw new Error('cdk-github-runners has no orchestrator to requeue through (the library changed its layout)');
      const s = this.orgs[org.name].secrets;
      // Provider construct path -> labels, as the provider selector gets them.
      const providers = Object.fromEntries(Object.values(this.orgs[org.name].providers).map((p) => [p.node.path, p.labels]));
      return { org: org.name, orchestrator, github: s.github, privateKey: s.privateKey, providers };
    });
    const fn = new nodejs.NodejsFunction(this, 'Requeue', {
      description: 'Starts a runner again for a job still queued with no runner coming for it',
      entry: path.join(LAMBDA_ROOT, 'requeue', 'handler.ts'),
      handler: 'handler',
      runtime: lambda.Runtime.NODEJS_22_X,
      architecture: lambda.Architecture.ARM_64,
      timeout: Duration.seconds(240),
      memorySize: 256,
      // Two rounds at once would count the same queued job twice.
      reservedConcurrentExecutions: 1,
      environment: {
        TARGETS: this.toJsonString(
          orgTargets.map((t) => ({
            org: t.org,
            stateMachineArn: t.orchestrator.stateMachineArn,
            githubSecretArn: t.github.secretArn,
            privateKeySecretArn: t.privateKey.secretArn,
            providers: t.providers,
          })),
        ),
        CLUSTER_ARN: this.cluster.clusterArn,
        MAX_CONCURRENT_TASKS: String(maxTasks),
        MAX_JOB_AGE_MINUTES: '360',
        // What the webhook handler gives its runners; the same routing as the selector. The allow list is built into the bundle, as for the selector.
        IDLE_TIMEOUT_SECONDS: String((config.runner?.idleTimeoutMinutes ?? 5) * 60),
        SHAPE_LABELS: [...(config.shapes ?? DEFAULT_SHAPES)]
          .sort((a, b) => a.vcpu - b.vcpu || a.memoryGiB - b.memoryGiB)
          .map((s) => s.label)
          .join(','),
        ...(allowDefine ? { ALLOW_LIST_EXPECTED: '1' } : {}),
        ...orgCapEnvironment(config),
        BUDGET_SECONDS: '200',
      },
      logGroup: new logs.LogGroup(this, 'RequeueLogs', {
        retention: retention(config.logRetentionDays ?? 30),
        removalPolicy: RemovalPolicy.DESTROY,
      }),
      bundling: { externalModules: ['@aws-sdk/*'], sourceMap: false, ...(allowDefine ? { define: allowDefine } : {}) },
    });
    for (const t of orgTargets) {
      t.orchestrator.grantStartExecution(fn);
      t.orchestrator.grantRead(fn);
      t.github.grantRead(fn);
      t.privateKey.grantRead(fn);
    }
    fn.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ['ecs:ListTasks'],
        resources: ['*'],
        conditions: { ArnEquals: { 'ecs:cluster': this.cluster.clusterArn } },
      }),
    );
    this.allowDescribeTasks(fn);
    new events.Rule(this, 'RequeueSchedule', {
      description: `${name}: start a runner for every queued job no idle or starting runner covers`,
      schedule: events.Schedule.rate(Duration.minutes(5)),
      targets: [new targets.LambdaFunction(fn)],
    });
    new cloudwatch.Alarm(this, 'RequeueFailing', {
      alarmDescription: `${name}: the requeue function is failing; a job stranded by a matrix's max-parallel may stay queued`,
      metric: fn.metricErrors({ period: Duration.minutes(5) }),
      threshold: 1,
      evaluationPeriods: 3,
      datapointsToAlarm: 3,
      comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
      treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
    }).addAlarmAction(new cwActions.SnsAction(this.alertTopic));
  }

  private addSecretSync(config: GrunConfig): void {
    const name = stackName(config);
    const syncConfig: Omit<SyncConfig, 'targets'> & { targets: unknown[] } = {
      readerRoleArn: config.sluis.readerRoleArn,
      ssmRegion: config.sluis.region ?? config.region,
      targets: config.orgs.map((org) => {
        const s = this.orgs[org.name].secrets;
        return {
          org: org.name,
          parameter: org.sluisParameter,
          githubSecretId: s.github.secretArn,
          privateKeySecretId: s.privateKey.secretArn,
          webhookSecretId: s.webhook.secretArn,
          runnerLevel: 'org',
        };
      }),
    };
    const fn = new nodejs.NodejsFunction(this, 'SecretSync', {
      description: 'Copies the GitHub Apps from the sluis account into the runners\' Secrets Manager secrets',
      entry: path.join(LAMBDA_ROOT, 'secret-sync', 'handler.ts'),
      handler: 'handler',
      runtime: lambda.Runtime.NODEJS_22_X,
      architecture: lambda.Architecture.ARM_64,
      timeout: Duration.seconds(60),
      memorySize: 256,
      // A deploy that overlaps a run must not run two at once.
      reservedConcurrentExecutions: 1,
      environment: { SYNC_CONFIG: this.toJsonString(syncConfig) },
      logGroup: new logs.LogGroup(this, 'SecretSyncLogs', {
        retention: retention(config.logRetentionDays ?? 30),
        removalPolicy: RemovalPolicy.DESTROY,
      }),
      bundling: { externalModules: ['@aws-sdk/*'], sourceMap: false },
    });
    fn.addToRolePolicy(new iam.PolicyStatement({ actions: ['sts:AssumeRole'], resources: [config.sluis.readerRoleArn] }));
    for (const org of config.orgs) {
      const s = this.orgs[org.name].secrets;
      for (const secret of [s.github, s.privateKey, s.webhook]) {
        secret.grantRead(fn);
        fn.addToRolePolicy(new iam.PolicyStatement({ actions: ['secretsmanager:PutSecretValue'], resources: [secret.secretArn] }));
      }
    }
    // Rotation in sluis has no overlap, and cdk-github-runners redelivers
    // failed webhooks for 30 minutes: stay well inside that window.
    new events.Rule(this, 'SecretSyncSchedule', {
      description: `${name}: sync the GitHub Apps into the runners' secrets`,
      schedule: events.Schedule.rate(Duration.minutes(config.sluis.syncIntervalMinutes ?? 5)),
      targets: [new targets.LambdaFunction(fn)],
    });
    new cloudwatch.Alarm(this, 'SecretSyncFailing', {
      alarmDescription: `${name}: the GitHub App sync is failing; a rotated webhook secret or key will not reach the runners`,
      metric: fn.metricErrors({ period: Duration.minutes(5) }),
      threshold: 1,
      evaluationPeriods: 3,
      datapointsToAlarm: 2,
      comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
      treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
    }).addAlarmAction(new cwActions.SnsAction(this.alertTopic));
  }

  private addBudget(config: GrunConfig, name: string): void {
    const tag = costTags(config);
    // Budgets checks at create time that it may publish to the topic, so the
    // policy must exist before the budget does. The budget only references the
    // topic, which would not order it after the policy.
    const policy = this.alertTopic.addToResourcePolicy(
      new iam.PolicyStatement({
        principals: [new iam.ServicePrincipal('budgets.amazonaws.com')],
        actions: ['sns:Publish'],
        resources: [this.alertTopic.topicArn],
        conditions: { StringEquals: { 'aws:SourceAccount': this.account } },
      }),
    );
    const subscriber = [{ subscriptionType: 'SNS', address: this.alertTopic.topicArn }];
    // A DAILY budget accepts ACTUAL notifications only: AWS rejects FORECASTED
    // on it at create time ("DAILY budget only supports notification type as
    // ACTUAL"), which `cdk synth` cannot see. Do not add a forecast here.
    const notify = (threshold: number) => ({
      notification: { notificationType: 'ACTUAL', comparisonOperator: 'GREATER_THAN', threshold, thresholdType: 'PERCENTAGE' },
      subscribers: subscriber,
    });
    const budget = new budgets.CfnBudget(this, 'DailyBudget', {
      budget: {
        budgetName: `${name}-daily`,
        budgetType: 'COST',
        timeUnit: 'DAILY',
        budgetLimit: { amount: config.costCap?.dailyBudgetUsd ?? 15, unit: 'USD' },
        // Everything tagged as this component. The budget lives in the
        // environment's account, which is what scopes it to the environment.
        // Needs the component cost allocation tag to be activated in Billing.
        costFilters: { TagKeyValue: [`user:${tag.componentKey}$${tag.componentValue}`] },
      },
      notificationsWithSubscribers: [notify(80), notify(100)],
    });
    if (policy.policyDependable) budget.node.addDependency(policy.policyDependable);
    // Fail fast: the budget is created in seconds and API Gateway custom
    // domains with mutual TLS keep provisioning for minutes. A budget that is
    // rejected after the domains exist rolls back into domains that are still
    // updating, which cannot be deleted ("There is already an update in
    // progress for the domain") and leaves the stack in ROLLBACK_FAILED.
    for (const domain of this.node.findAll()) {
      if (domain instanceof apigateway.CfnDomainName) domain.addDependency(budget);
    }
  }
}
