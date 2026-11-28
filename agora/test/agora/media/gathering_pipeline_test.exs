defmodule Agora.Media.GatheringPipelineTest do
  use Agora.DataCase, async: true

  import Agora.AccountsFixtures

  alias Agora.Gatherings
  alias Agora.Media.GatheringPipeline

  describe "stop/1 when no pipeline is registered (never connected, or already crashed)" do
    test "a live Gathering is marked ended, listeners are notified, and it's archived" do
      user = user_fixture()
      {:ok, gathering} = Gatherings.create_gathering(user.id, %{"title" => "Sunday service"})
      Gatherings.mark_live!(gathering.id)

      Phoenix.PubSub.subscribe(Agora.PubSub, "gathering:#{gathering.id}")

      assert :ok = GatheringPipeline.stop(gathering.id)

      assert Gatherings.get!(gathering.id).status == :ended
      assert_receive {:gathering_ended, id}
      assert id == gathering.id
      assert_enqueued(worker: Agora.Workers.ArchiveGathering, args: %{gathering_id: gathering.id})
    end

    test "a scheduled Gathering that never went live is simply cancelled" do
      user = user_fixture()
      {:ok, gathering} = Gatherings.create_gathering(user.id, %{"title" => "Never started"})

      assert :ok = GatheringPipeline.stop(gathering.id)

      assert Gatherings.get!(gathering.id).status == :ended
    end

    test "calling it again on an already-ended Gathering is a no-op — no duplicate archive job" do
      user = user_fixture()
      {:ok, gathering} = Gatherings.create_gathering(user.id, %{"title" => "Sunday service"})
      Gatherings.mark_live!(gathering.id)

      GatheringPipeline.stop(gathering.id)
      GatheringPipeline.stop(gathering.id)

      jobs =
        all_enqueued(worker: Agora.Workers.ArchiveGathering, args: %{gathering_id: gathering.id})

      assert length(jobs) == 1
    end
  end

  describe "stop/1 when a pipeline is registered" do
    test "delegates to it via Membrane.Pipeline.call/2 instead of ending it directly" do
      user = user_fixture()
      {:ok, gathering} = Gatherings.create_gathering(user.id, %{"title" => "Sunday service"})
      Gatherings.mark_live!(gathering.id)

      test_pid = self()
      {:ok, _pid} = FakePipeline.start_link(gathering_id: gathering.id, test_pid: test_pid)

      assert :ok = GatheringPipeline.stop(gathering.id)

      assert_receive {:got_call, :stop_broadcast}

      # FakePipeline is a bare echo stub — it doesn't run the real
      # end_gathering_once/1 side effects a real pipeline's own
      # handle_call(:stop_broadcast, ...) would. Status staying :live
      # here proves stop/1 delegated rather than ending it twice over.
      assert Gatherings.get!(gathering.id).status == :live
    end
  end
end
